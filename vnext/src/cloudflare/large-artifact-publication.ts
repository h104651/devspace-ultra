import { createHash } from 'crypto';
import { LargeArtifactManifest, LargeArtifactLocalReceipt, normalizeLargeArtifactManifest,
    largeArtifactTransferKey, validateLargeArtifactLocalReceipt, LARGE_ARTIFACT_PART_BYTES } from '../storage/large-artifact-manifest';

// Single logical object, never a way to evade the existing R2 artifact ceiling.
// This internal adapter requires a protected, already verified part source.
export interface LargePublicationQuota {
    assertDurableReady(): void;
    getLimits(): { maxSingleArtifactBytes: number };
    reservePut(sizeBytes: number): Promise<void>;
    reserveGet(): Promise<void>;
}
export interface LargePublicationBucket {
    head(key: string): Promise<any>;
    put(key: string, stream: any, options: any): Promise<any>;
    get(key: string, options: any): Promise<any>;
}
export interface LargePublicationReceipt { key: string; sizeBytes: number; sha256: string; status: 'verified-r2-only' }
type PartReader = (index: number) => Promise<Uint8Array>;
type FixedStreamFactory = (length: number) => { readable: any; writable: any };
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function requireOk(v: unknown, code: string): asserts v { if (!v) throw new Error(code); }

export class R2LargeArtifactPublisher {
    private busy = false;
    constructor(private readonly bucket: LargePublicationBucket, private readonly quota: LargePublicationQuota,
        private readonly fixedStream: FixedStreamFactory) { }
    private async verifyHeadAndReadback(
        m: LargeArtifactManifest,
        key: string,
        objectKey: string,
        head: any,
        authority: () => void
    ): Promise<LargePublicationReceipt> {
        requireOk(head, 'LARGE_R2_OBJECT_MISSING');
        requireOk(head.size === m.sizeBytes && typeof head.etag === 'string' && head.etag.length > 0 &&
            head.customMetadata?.transferKey === key && head.customMetadata?.sha256 === m.sha256, 'LARGE_R2_OBJECT_CONFLICT');
        const total = createHash('sha256');
        for (let i = 0; i < m.partsSha.length; i++) {
            const offset = i * LARGE_ARTIFACT_PART_BYTES, length = Math.min(LARGE_ARTIFACT_PART_BYTES, m.sizeBytes - offset);
            authority(); await this.quota.reserveGet(); authority();
            const obj = await this.bucket.get(objectKey, { range: { offset, length }, onlyIf: { etagMatches: head.etag } });
            authority();
            requireOk(obj && obj.etag === head.etag && obj.size === m.sizeBytes && obj.range?.offset === offset && obj.range?.length === length &&
                typeof obj.arrayBuffer === 'function', 'LARGE_R2_READBACK_MISSING');
            const b = new Uint8Array(await obj.arrayBuffer()); authority();
            requireOk(b.byteLength === length && digest(b) === m.partsSha[i], 'LARGE_R2_READBACK_INTEGRITY');
            total.update(b);
        }
        requireOk(total.digest('hex') === m.sha256, 'LARGE_R2_PAYLOAD_INTEGRITY'); authority();
        return { key, sizeBytes: m.sizeBytes, sha256: m.sha256, status: 'verified-r2-only' };
    }
    async verifyPublished(input: LargeArtifactManifest, allowed: () => boolean): Promise<LargePublicationReceipt> {
        requireOk(!this.busy, 'LARGE_PUBLICATION_BUSY');
        this.busy = true;
        try {
            const m = normalizeLargeArtifactManifest(input), key = largeArtifactTransferKey(m);
            this.quota.assertDurableReady();
            const limit = Math.min(20 * 1024 * 1024, this.quota.getLimits().maxSingleArtifactBytes);
            requireOk(Number.isSafeInteger(limit) && m.sizeBytes <= limit, 'LARGE_R2_LOGICAL_LIMIT');
            const objectKey = 'large-v1/' + key + '/payload';
            const authority = () => { this.quota.assertDurableReady(); requireOk(allowed() === true, 'LARGE_ARTIFACT_ATTEMPT_FENCED'); };
            authority(); await this.quota.reserveGet(); authority();
            const head = await this.bucket.head(objectKey); authority();
            return await this.verifyHeadAndReadback(m, key, objectKey, head, authority);
        } finally { this.busy = false; }
    }
    async publish(input: LargeArtifactManifest, localReceipt: LargeArtifactLocalReceipt, readPart: PartReader,
        allowed: () => boolean): Promise<LargePublicationReceipt> {
        requireOk(!this.busy, 'LARGE_PUBLICATION_BUSY');
        this.busy = true;
        try {
            const m = normalizeLargeArtifactManifest(input), key = largeArtifactTransferKey(m);
            validateLargeArtifactLocalReceipt(m, key, localReceipt);
            this.quota.assertDurableReady();
            const limit = Math.min(20 * 1024 * 1024, this.quota.getLimits().maxSingleArtifactBytes);
            requireOk(Number.isSafeInteger(limit) && m.sizeBytes <= limit, 'LARGE_R2_LOGICAL_LIMIT');
            const objectKey = 'large-v1/' + key + '/payload';
            const authority = () => { this.quota.assertDurableReady(); requireOk(allowed() === true, 'LARGE_ARTIFACT_ATTEMPT_FENCED'); };
            const getHead = async () => {
                authority(); await this.quota.reserveGet(); authority();
                const value = await this.bucket.head(objectKey); authority(); return value;
            };
            let head = await getHead();
            if (!head) {
                // Reservation persists before any object write. Failed or uncertain PUT
                // never releases accounting automatically. Conditional PUT cannot replace data.
                await this.quota.reservePut(m.sizeBytes); authority();
                const { readable, writable } = this.fixedStream(m.sizeBytes);
                const writer = writable.getWriter();
                const abort = async () => {
                    // If PUT failed before taking the readable side, cancel it to
                    // unblock a producer waiting on stream backpressure.
                    try { if (!readable.locked) await readable.cancel('LARGE_PUBLICATION_ABORTED'); } catch {}
                    try { await writer.abort('LARGE_PUBLICATION_ABORTED'); } catch {}
                };
                const produce = async () => {
                    const total = createHash('sha256');
                    for (let i = 0; i < m.partsSha.length; i++) {
                        authority(); const part = await readPart(i); authority();
                        requireOk(part instanceof Uint8Array && part.byteLength === Math.min(LARGE_ARTIFACT_PART_BYTES, m.sizeBytes - i * LARGE_ARTIFACT_PART_BYTES), 'LARGE_R2_PART_INTEGRITY');
                        const bytes = new Uint8Array(part);
                        requireOk(digest(bytes) === m.partsSha[i], 'LARGE_R2_PART_INTEGRITY');
                        total.update(bytes); await writer.write(bytes);
                    }
                    authority(); requireOk(total.digest('hex') === m.sha256, 'LARGE_R2_PAYLOAD_INTEGRITY');
                    await writer.close();
                };
                const pumping = produce().catch(async err => { await abort(); throw err; });
                const putting = Promise.resolve().then(() => this.bucket.put(objectKey, readable, {
                    onlyIf: { etagDoesNotMatch: '*' }, sha256: m.sha256,
                    httpMetadata: { contentType: 'application/octet-stream' },
                    customMetadata: { transferKey: key, sha256: m.sha256 }
                })).then(value => { requireOk(value, 'LARGE_R2_CONDITIONAL_CONFLICT'); return value; });
                try { await Promise.all([pumping, putting]); }
                catch (err) { await abort(); await Promise.allSettled([pumping, putting]); throw err; }
                finally { writer.releaseLock(); }
                authority(); head = await getHead();
            }
            // No task success, public artifact ID, or cleanup permission yet.
            return await this.verifyHeadAndReadback(m, key, objectKey, head, authority);
        } finally { this.busy = false; }
    }
}
