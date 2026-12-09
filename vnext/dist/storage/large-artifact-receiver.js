"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.FileLargeArtifactReceiver = void 0;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const crypto = __importStar(require("crypto"));
const large_artifact_manifest_1 = require("./large-artifact-manifest");
function sha256Hex(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}
function writeFileAtomicSync(targetPath, bytes) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, targetPath);
}
class FileLargeArtifactReceiver {
    rootDir;
    constructor(baseDir) {
        this.rootDir = path.resolve(baseDir);
        fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    }
    assertValidKey(key) {
        if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
            throw new Error('LARGE_ARTIFACT_KEY_DENIED');
        }
        return path.join(this.rootDir, key);
    }
    readManifestState(key) {
        const dir = this.assertValidKey(key);
        const metaPath = path.join(dir, 'manifest.json');
        if (!fs.existsSync(metaPath)) {
            throw new Error('LARGE_ARTIFACT_TRANSFER_UNKNOWN');
        }
        const raw = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        const manifest = (0, large_artifact_manifest_1.normalizeLargeArtifactManifest)(raw.manifest);
        if (raw.key !== key || (0, large_artifact_manifest_1.largeArtifactTransferKey)(manifest) !== key) {
            throw new Error('LARGE_ARTIFACT_TRANSFER_CONFLICT');
        }
        return {
            key,
            manifest,
            createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
            updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now()
        };
    }
    partPath(dir, index) {
        return path.join(dir, `part-${String(index).padStart(4, '0')}.bin`);
    }
    slicePath(dir, partIndex, sliceIndex) {
        return path.join(dir, `part-${String(partIndex).padStart(4, '0')}.slice-${sliceIndex}.bin`);
    }
    requireAllowed(manifest, allowed) {
        if (!allowed(manifest)) {
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        }
    }
    async begin(input, allowed) {
        const manifest = (0, large_artifact_manifest_1.normalizeLargeArtifactManifest)(input);
        const key = (0, large_artifact_manifest_1.largeArtifactTransferKey)(manifest);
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
    async missing(key, allowed) {
        const { manifest } = this.readManifestState(key);
        this.requireAllowed(manifest, allowed);
        const dir = this.assertValidKey(key);
        const out = [];
        for (let i = 0; i < manifest.partsSha.length; i++) {
            if (!fs.existsSync(this.partPath(dir, i))) {
                out.push(i);
            }
        }
        return out;
    }
    async put(key, index, bytes, allowed) {
        const { manifest } = this.readManifestState(key);
        this.requireAllowed(manifest, allowed);
        if (!Number.isInteger(index) || index < 0 || index >= manifest.partsSha.length || !(bytes instanceof Uint8Array)) {
            throw new Error('LARGE_ARTIFACT_PART_DENIED');
        }
        const expectedLen = Math.min(large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, manifest.sizeBytes - index * large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES);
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
                try {
                    fs.unlinkSync(sp);
                }
                catch { }
            }
        }
    }
    async putSlice(key, partIndex, sliceIndex, sliceCount, bytes, allowed) {
        const { manifest } = this.readManifestState(key);
        this.requireAllowed(manifest, allowed);
        if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= manifest.partsSha.length || !(bytes instanceof Uint8Array)) {
            throw new Error('LARGE_ARTIFACT_PART_DENIED');
        }
        const partLen = Math.min(large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, manifest.sizeBytes - partIndex * large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES);
        const expectedSlices = partLen > large_artifact_manifest_1.LARGE_ARTIFACT_PART_SLICE_BYTES ? 2 : 1;
        if (sliceCount !== expectedSlices || !Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= sliceCount) {
            throw new Error('LARGE_ARTIFACT_PART_DENIED');
        }
        const expectedSliceLen = sliceCount === 1
            ? partLen
            : (sliceIndex === 0 ? large_artifact_manifest_1.LARGE_ARTIFACT_PART_SLICE_BYTES : partLen - large_artifact_manifest_1.LARGE_ARTIFACT_PART_SLICE_BYTES);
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
    async finish(key, allowed) {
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
            const expectedLen = Math.min(large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, manifest.sizeBytes - i * large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES);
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
    async readVerifiedPart(key, index, allowed) {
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
        const expectedLen = Math.min(large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, manifest.sizeBytes - index * large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES);
        if (bytes.length !== expectedLen || sha256Hex(bytes) !== manifest.partsSha[index]) {
            throw new Error('LARGE_ARTIFACT_PART_INTEGRITY_FAILED');
        }
        return bytes;
    }
    has(key) {
        const dir = this.assertValidKey(key);
        return fs.existsSync(path.join(dir, 'manifest.json'));
    }
    manifest(key) {
        return this.readManifestState(key).manifest;
    }
    release(key) {
        const dir = this.assertValidKey(key);
        if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
}
exports.FileLargeArtifactReceiver = FileLargeArtifactReceiver;
