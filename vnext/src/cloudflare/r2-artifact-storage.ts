import { ArtifactMetadata } from '../types/artifacts';
import { R2UsageGuard } from './r2-usage-guard';

export interface R2Bucket {
  put(key: string, value: any, options?: any): Promise<any>;
  get(key: string): Promise<any>;
  head?(key: string): Promise<any>;
  delete(key: string): Promise<void>;
}

export const INLINE_SIZE_THRESHOLD_BYTES = 256 * 1024;

const ALWAYS_OBJECT_STORAGE = new Set<ArtifactMetadata['type']>([
  'binary', 'image', 'archive', 'notebook'
]);

function safeFilename(filename: string): string {
  return filename.replace(/[\\/\0]/g, '_').slice(0, 180) || 'artifact.bin';
}

export class CloudflareR2ArtifactStorage {
  private r2?: R2Bucket;
  private guard?: R2UsageGuard;

  constructor(r2Bucket?: R2Bucket, guard?: R2UsageGuard) {
    this.r2 = r2Bucket;
    this.guard = guard;
  }

  public getGuard(): R2UsageGuard | undefined {
    return this.guard;
  }

  public objectKey(metadata: Pick<ArtifactMetadata, 'taskId' | 'id' | 'name'>): string {
    if (typeof metadata.id === 'string' && /^art-large-[a-f0-9]{64}$/.test(metadata.id)) {
      return `large-v1/${metadata.id.slice('art-large-'.length)}/payload`;
    }
    return `tasks/${metadata.taskId}/${metadata.id}_${safeFilename(metadata.name)}`;
  }

  public async saveArtifact(
    taskId: string,
    filename: string,
    content: string | ArrayBuffer | Uint8Array,
    type: ArtifactMetadata['type'] = 'binary',
    mimeType?: string
  ): Promise<{ metadata: ArtifactMetadata; r2Key?: string }> {
    const id = `art-${crypto.randomUUID()}`;
    const rawBuffer = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
    const hashBuffer = await crypto.subtle.digest('SHA-256', rawBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const sha256 = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

    let preview: string | undefined;
    if (['log', 'stdout', 'stderr', 'json', 'csv'].includes(type)) {
      const text = typeof content === 'string' ? content : new TextDecoder().decode(rawBuffer);
      preview = text.length > 5000 ? text.substring(0, 5000) + '... [truncated]' : text;
    }

    const metadata: ArtifactMetadata = {
      id,
      taskId,
      name: safeFilename(filename),
      type,
      mimeType,
      sizeBytes: rawBuffer.byteLength,
      sha256,
      preview,
      createdAt: Date.now()
    };

    const r2Key = await this.saveArtifactPayload(metadata, rawBuffer);
    return { metadata, r2Key };
  }

  public async saveArtifactPayload(
    metadata: ArtifactMetadata,
    content: string | ArrayBuffer | Uint8Array
  ): Promise<string | undefined> {
    if (!this.r2) return undefined;

    const rawBuffer = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
    const shouldStore = rawBuffer.byteLength >= INLINE_SIZE_THRESHOLD_BYTES || ALWAYS_OBJECT_STORAGE.has(metadata.type);
    if (!shouldStore) return undefined;

    // Reservation-first: Durably reserve quota BEFORE calling R2.put
    if (this.guard) {
      await this.guard.reservePut(rawBuffer.byteLength);
    }

    const key = this.objectKey(metadata);
    await this.r2.put(key, rawBuffer, {
      httpMetadata: metadata.mimeType ? { contentType: metadata.mimeType } : undefined,
      customMetadata: {
        taskId: metadata.taskId,
        artifactId: metadata.id,
        sha256: metadata.sha256,
        originalName: metadata.name
      }
    });

    return key;
  }

  // Require guarded durable object storage and verify readback before
  // returning. A deterministic existing payload is reused on retry.
  public async saveVerifiedArtifactPayload(metadata: ArtifactMetadata, content: Uint8Array): Promise<void> {
      if (!this.r2 || !this.guard || metadata.type !== 'binary' ||
          !/^art-staged-[a-f0-9]{64}-[0-9]{2}$/.test(metadata.id) ||
          !(content instanceof Uint8Array) || content.byteLength !== metadata.sizeBytes ||
          content.byteLength > 16 * 1024 * 1024)
          throw new Error('VERIFIED_ARTIFACT_DURABILITY_UNAVAILABLE');
      const bytes = new Uint8Array(content);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      if (sha256 !== metadata.sha256)
          throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
      if (await this.getArtifact(metadata))
          return;
      if (await this.saveArtifactPayload(metadata, bytes) !== this.objectKey(metadata))
          throw new Error('VERIFIED_ARTIFACT_DURABILITY_UNAVAILABLE');
      if (!(await this.getArtifact(metadata)))
          throw new Error('VERIFIED_ARTIFACT_READBACK_MISSING');
  }
  public async headArtifact(r2Key: string): Promise<any | null> {
    if (!this.r2 || typeof this.r2.head !== 'function') return null;

    // Reservation-first: HEAD is a Class B operation in R2; reserve BEFORE calling R2.head
    if (this.guard) {
      await this.guard.reserveGet();
    }

    return await this.r2.head(r2Key);
  }

  public async getArtifactContent(r2Key: string): Promise<ArrayBuffer | null> {
    if (!this.r2) return null;

    // Reservation-first: Durably reserve Class B operation BEFORE calling R2.get
    if (this.guard) {
      await this.guard.reserveGet();
    }

    const obj = await this.r2.get(r2Key);
    if (!obj) return null;

    return obj.arrayBuffer();
  }

  public async getArtifact(metadata: ArtifactMetadata): Promise<ArrayBuffer | null> {
    const content = await this.getArtifactContent(this.objectKey(metadata));
    if (content === null) return null;
    const digest = await crypto.subtle.digest('SHA-256', content);
    const sha256 = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    if (content.byteLength !== metadata.sizeBytes || sha256 !== metadata.sha256) {
      throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
    }
    return content;
  }

  public async deleteArtifact(r2Key: string, sizeBytes?: number): Promise<void> {
    if (!this.r2) return;

    // Reservation-first: Durably reserve Class A operation BEFORE calling R2.delete
    if (this.guard) {
      await this.guard.reserveDelete();
    }

    await this.r2.delete(r2Key);

    if (this.guard) {
      await this.guard.confirmDelete(sizeBytes);
    }
  }
}
