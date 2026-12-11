"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CloudflareR2ArtifactStorage = exports.INLINE_SIZE_THRESHOLD_BYTES = void 0;
exports.INLINE_SIZE_THRESHOLD_BYTES = 256 * 1024;
const ALWAYS_OBJECT_STORAGE = new Set([
    'binary', 'image', 'archive', 'notebook'
]);
function safeFilename(filename) {
    return filename.replace(/[\\/\0]/g, '_').slice(0, 180) || 'artifact.bin';
}
class CloudflareR2ArtifactStorage {
    r2;
    guard;
    constructor(r2Bucket, guard) {
        this.r2 = r2Bucket;
        this.guard = guard;
    }
    getGuard() {
        return this.guard;
    }
    objectKey(metadata) {
        if (typeof metadata.id === 'string' && /^art-large-[a-f0-9]{64}$/.test(metadata.id)) {
            return `large-v1/${metadata.id.slice('art-large-'.length)}/payload`;
        }
        return `tasks/${metadata.taskId}/${metadata.id}_${safeFilename(metadata.name)}`;
    }
    async saveArtifact(taskId, filename, content, type = 'binary', mimeType) {
        const id = `art-${crypto.randomUUID()}`;
        const rawBuffer = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
        const hashBuffer = await crypto.subtle.digest('SHA-256', rawBuffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        const sha256 = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
        let preview;
        if (['log', 'stdout', 'stderr', 'json', 'csv'].includes(type)) {
            const text = typeof content === 'string' ? content : new TextDecoder().decode(rawBuffer);
            preview = text.length > 5000 ? text.substring(0, 5000) + '... [truncated]' : text;
        }
        const metadata = {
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
    async saveArtifactPayload(metadata, content) {
        if (!this.r2)
            return undefined;
        const rawBuffer = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
        const shouldStore = rawBuffer.byteLength >= exports.INLINE_SIZE_THRESHOLD_BYTES || ALWAYS_OBJECT_STORAGE.has(metadata.type);
        if (!shouldStore)
            return undefined;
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
    async saveVerifiedArtifactPayload(metadata, content) {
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
    async headArtifact(r2Key) {
        if (!this.r2 || typeof this.r2.head !== 'function')
            return null;
        // Reservation-first: HEAD is a Class B operation in R2; reserve BEFORE calling R2.head
        if (this.guard) {
            await this.guard.reserveGet();
        }
        return await this.r2.head(r2Key);
    }
    async getArtifactContent(r2Key) {
        if (!this.r2)
            return null;
        // Reservation-first: Durably reserve Class B operation BEFORE calling R2.get
        if (this.guard) {
            await this.guard.reserveGet();
        }
        const obj = await this.r2.get(r2Key);
        if (!obj)
            return null;
        return obj.arrayBuffer();
    }
    async getArtifact(metadata) {
        const content = await this.getArtifactContent(this.objectKey(metadata));
        if (content === null)
            return null;
        const digest = await crypto.subtle.digest('SHA-256', content);
        const sha256 = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
        if (content.byteLength !== metadata.sizeBytes || sha256 !== metadata.sha256) {
            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        }
        return content;
    }
    async deleteArtifact(r2Key, sizeBytes) {
        if (!this.r2)
            return;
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
exports.CloudflareR2ArtifactStorage = CloudflareR2ArtifactStorage;
