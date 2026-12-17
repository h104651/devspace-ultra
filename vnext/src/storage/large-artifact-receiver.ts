import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { LargeArtifactReservationStore } from '../gateway/large-artifact-coordinator';
import {
  LARGE_ARTIFACT_PART_BYTES,
  LARGE_ARTIFACT_PART_SLICE_BYTES,
  LargeArtifactLocalReceipt,
  LargeArtifactManifest,
  largeArtifactTransferKey,
  normalizeLargeArtifactManifest
} from './large-artifact-manifest';

interface StoredLargeManifestState {
  key: string;
  manifest: LargeArtifactManifest;
  createdAt: number;
  updatedAt: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function writeFileAtomicSync(targetPath: string, bytes: Uint8Array): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
}

export class FileLargeArtifactReceiver implements LargeArtifactReservationStore {
  private readonly rootDir: string;

  constructor(baseDir: string) {
    this.rootDir = path.resolve(baseDir);
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
  }

  private assertValidKey(key: string): string {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
      throw new Error('LARGE_ARTIFACT_KEY_DENIED');
    }
    return path.join(this.rootDir, key);
  }

  private readManifestState(key: string): StoredLargeManifestState {
    const dir = this.assertValidKey(key);
    const metaPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(metaPath)) {
      throw new Error('LARGE_ARTIFACT_TRANSFER_UNKNOWN');
    }
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    const manifest = normalizeLargeArtifactManifest(raw.manifest);
    if (raw.key !== key || largeArtifactTransferKey(manifest) !== key) {
      throw new Error('LARGE_ARTIFACT_TRANSFER_CONFLICT');
    }
    return {
      key,
      manifest,
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
    };
  }

  private partPath(dir: string, index: number): string {
    return path.join(dir, `part-${String(index).padStart(4, '0')}.bin`);
  }

  private slicePath(dir: string, partIndex: number, sliceIndex: number): string {
    return path.join(dir, `part-${String(partIndex).padStart(4, '0')}.slice-${sliceIndex}.bin`);
  }

  private requireAllowed(manifest: LargeArtifactManifest, allowed: (m: LargeArtifactManifest) => boolean): void {
    if (!allowed(manifest)) {
      throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
    }
  }

  public async begin(input: LargeArtifactManifest, allowed: (m: LargeArtifactManifest) => boolean): Promise<string> {
    const manifest = normalizeLargeArtifactManifest(input);
    const key = largeArtifactTransferKey(manifest);
    this.requireAllowed(manifest, allowed);
    const dir = this.assertValidKey(key);
    const metaPath = path.join(dir, 'manifest.json');
    if (fs.existsSync(metaPath)) {
      const existing = this.readManifestState(key);
      if (JSON.stringify(existing.manifest) !== JSON.stringify(manifest)) {
        throw new Error('LARGE_ARTIFACT_TRANSFER_CONFLICT');
      }
      return key;
    }
    const now = Date.now();
    this.requireAllowed(manifest, allowed);
    writeFileAtomicSync(metaPath, Buffer.from(JSON.stringify({ key, manifest, createdAt: now, updatedAt: now }), 'utf-8'));
    return key;
  }

  public async missing(key: string, allowed: (m: LargeArtifactManifest) => boolean): Promise<number[]> {
    const { manifest } = this.readManifestState(key);
    this.requireAllowed(manifest, allowed);
    const dir = this.assertValidKey(key);
    const out: number[] = [];
    for (let i = 0; i < manifest.partsSha.length; i++) {
      if (!fs.existsSync(this.partPath(dir, i))) {
        out.push(i);
      }
    }
    return out;
  }

  public async put(key: string, index: number, bytes: Uint8Array, allowed: (m: LargeArtifactManifest) => boolean): Promise<void> {
    const { manifest } = this.readManifestState(key);
    this.requireAllowed(manifest, allowed);
    if (!Number.isInteger(index) || index < 0 || index >= manifest.partsSha.length || !(bytes instanceof Uint8Array)) {
      throw new Error('LARGE_ARTIFACT_PART_DENIED');
    }
    const expectedLen = Math.min(LARGE_ARTIFACT_PART_BYTES, manifest.sizeBytes - index * LARGE_ARTIFACT_PART_BYTES);
    if (bytes.byteLength !== expectedLen || sha256Hex(bytes) !== manifest.partsSha[index]) {
      throw new Error('LARGE_ARTIFACT_PART_INTEGRITY_FAILED');
    }
    const dir = this.assertValidKey(key);
    const target = this.partPath(dir, index);
    if (fs.existsSync(target)) {
      const existing = fs.readFileSync(target);
      if (existing.length === expectedLen && sha256Hex(existing) === manifest.partsSha[index]) {
        return;
      }
      throw new Error('LARGE_ARTIFACT_PART_CONFLICT');
    }
    this.requireAllowed(manifest, allowed);
    writeFileAtomicSync(target, bytes);
    for (let s = 0; s < 2; s++) {
      const sp = this.slicePath(dir, index, s);
      if (fs.existsSync(sp)) {
        try { fs.unlinkSync(sp); } catch {}
      }
    }
  }

  public async putSlice(
    key: string,
    partIndex: number,
    sliceIndex: number,
    sliceCount: number,
    bytes: Uint8Array,
    allowed: (m: LargeArtifactManifest) => boolean
  ): Promise<void> {
    const { manifest } = this.readManifestState(key);
    this.requireAllowed(manifest, allowed);
    if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= manifest.partsSha.length || !(bytes instanceof Uint8Array)) {
      throw new Error('LARGE_ARTIFACT_PART_DENIED');
    }
    const partLen = Math.min(LARGE_ARTIFACT_PART_BYTES, manifest.sizeBytes - partIndex * LARGE_ARTIFACT_PART_BYTES);
    const expectedSlices = partLen > LARGE_ARTIFACT_PART_SLICE_BYTES ? 2 : 1;
    if (sliceCount !== expectedSlices || !Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= sliceCount) {
      throw new Error('LARGE_ARTIFACT_PART_DENIED');
    }
    const expectedSliceLen = sliceCount === 1
      ? partLen
      : (sliceIndex === 0 ? LARGE_ARTIFACT_PART_SLICE_BYTES : partLen - LARGE_ARTIFACT_PART_SLICE_BYTES);
    if (bytes.byteLength !== expectedSliceLen) {
      throw new Error('LARGE_ARTIFACT_PART_DENIED');
    }
    if (sliceCount === 1) {
      await this.put(key, partIndex, bytes, allowed);
      return;
    }
    const dir = this.assertValidKey(key);
    if (fs.existsSync(this.partPath(dir, partIndex))) {
      return;
    }
    this.requireAllowed(manifest, allowed);
    writeFileAtomicSync(this.slicePath(dir, partIndex, sliceIndex), bytes);
    const s0 = this.slicePath(dir, partIndex, 0);
    const s1 = this.slicePath(dir, partIndex, 1);
    if (fs.existsSync(s0) && fs.existsSync(s1)) {
      const b0 = fs.readFileSync(s0);
      const b1 = fs.readFileSync(s1);
      const combined = Buffer.concat([b0, b1]);
      await this.put(key, partIndex, combined, allowed);
    }
  }

  public async finish(key: string, allowed: (m: LargeArtifactManifest) => boolean): Promise<LargeArtifactLocalReceipt> {
    const { manifest } = this.readManifestState(key);
    this.requireAllowed(manifest, allowed);
    const dir = this.assertValidKey(key);
    const fullHash = crypto.createHash('sha256');
    let totalBytes = 0;
    for (let i = 0; i < manifest.partsSha.length; i++) {
      this.requireAllowed(manifest, allowed);
      const p = this.partPath(dir, i);
      if (!fs.existsSync(p)) {
        throw new Error('LARGE_ARTIFACT_INCOMPLETE');
      }
      const bytes = fs.readFileSync(p);
      const expectedLen = Math.min(LARGE_ARTIFACT_PART_BYTES, manifest.sizeBytes - i * LARGE_ARTIFACT_PART_BYTES);
      if (bytes.length !== expectedLen || sha256Hex(bytes) !== manifest.partsSha[i]) {
        throw new Error('LARGE_ARTIFACT_PART_INTEGRITY_FAILED');
      }
      fullHash.update(bytes);
      totalBytes += bytes.length;
    }
    if (totalBytes !== manifest.sizeBytes || fullHash.digest('hex') !== manifest.sha256) {
      throw new Error('LARGE_ARTIFACT_INTEGRITY_FAILED');
    }
    this.requireAllowed(manifest, allowed);
    return {
      key,
      sizeBytes: manifest.sizeBytes,
      sha256: manifest.sha256,
      status: 'verified-local-only'
    };
  }

  public async readVerifiedPart(key: string, index: number, allowed: (m: LargeArtifactManifest) => boolean): Promise<Uint8Array> {
    const { manifest } = this.readManifestState(key);
    this.requireAllowed(manifest, allowed);
    if (!Number.isInteger(index) || index < 0 || index >= manifest.partsSha.length) {
      throw new Error('LARGE_ARTIFACT_PART_DENIED');
    }
    const dir = this.assertValidKey(key);
    const p = this.partPath(dir, index);
    if (!fs.existsSync(p)) {
      throw new Error('LARGE_ARTIFACT_INCOMPLETE');
    }
    const bytes = fs.readFileSync(p);
    const expectedLen = Math.min(LARGE_ARTIFACT_PART_BYTES, manifest.sizeBytes - index * LARGE_ARTIFACT_PART_BYTES);
    if (bytes.length !== expectedLen || sha256Hex(bytes) !== manifest.partsSha[index]) {
      throw new Error('LARGE_ARTIFACT_PART_INTEGRITY_FAILED');
    }
    return bytes;
  }

  public has(key: string): boolean {
    const dir = this.assertValidKey(key);
    return fs.existsSync(path.join(dir, 'manifest.json'));
  }

  public manifest(key: string): LargeArtifactManifest {
    return this.readManifestState(key).manifest;
  }

  public release(key: string): void {
    const dir = this.assertValidKey(key);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
