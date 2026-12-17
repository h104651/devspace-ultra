"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.R2LargeArtifactPublisher = void 0;
const crypto_1 = require("crypto");
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
const digest = (bytes) => (0, crypto_1.createHash)('sha256').update(bytes).digest('hex');
function requireOk(v, code) { if (!v)
    throw new Error(code); }
class R2LargeArtifactPublisher {
    bucket;
    quota;
    fixedStream;
    busy = false;
    constructor(bucket, quota, fixedStream) {
        this.bucket = bucket;
        this.quota = quota;
        this.fixedStream = fixedStream;
    }
    async verifyHeadAndReadback(m, key, objectKey, head, authority) {
        requireOk(head, 'LARGE_R2_OBJECT_MISSING');
        requireOk(head.size === m.sizeBytes && typeof head.etag === 'string' && head.etag.length > 0 &&
            head.customMetadata?.transferKey === key && head.customMetadata?.sha256 === m.sha256, 'LARGE_R2_OBJECT_CONFLICT');
        const total = (0, crypto_1.createHash)('sha256');
        for (let i = 0; i < m.partsSha.length; i++) {
            const offset = i * large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, length = Math.min(large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, m.sizeBytes - offset);
            authority();
            await this.quota.reserveGet();
            authority();
            const obj = await this.bucket.get(objectKey, { range: { offset, length }, onlyIf: { etagMatches: head.etag } });
            authority();
            requireOk(obj && obj.etag === head.etag && obj.size === m.sizeBytes && obj.range?.offset === offset && obj.range?.length === length &&
                typeof obj.arrayBuffer === 'function', 'LARGE_R2_READBACK_MISSING');
            const b = new Uint8Array(await obj.arrayBuffer());
            authority();
            requireOk(b.byteLength === length && digest(b) === m.partsSha[i], 'LARGE_R2_READBACK_INTEGRITY');
            total.update(b);
        }
        requireOk(total.digest('hex') === m.sha256, 'LARGE_R2_PAYLOAD_INTEGRITY');
        authority();
        return { key, sizeBytes: m.sizeBytes, sha256: m.sha256, status: 'verified-r2-only' };
    }
    async verifyPublished(input, allowed) {
        requireOk(!this.busy, 'LARGE_PUBLICATION_BUSY');
        this.busy = true;
        try {
            const m = (0, large_artifact_manifest_1.normalizeLargeArtifactManifest)(input), key = (0, large_artifact_manifest_1.largeArtifactTransferKey)(m);
            this.quota.assertDurableReady();
            const limit = Math.min(20 * 1024 * 1024, this.quota.getLimits().maxSingleArtifactBytes);
            requireOk(Number.isSafeInteger(limit) && m.sizeBytes <= limit, 'LARGE_R2_LOGICAL_LIMIT');
            const objectKey = 'large-v1/' + key + '/payload';
            const authority = () => { this.quota.assertDurableReady(); requireOk(allowed() === true, 'LARGE_ARTIFACT_ATTEMPT_FENCED'); };
            authority();
            await this.quota.reserveGet();
            authority();
            const head = await this.bucket.head(objectKey);
            authority();
            return await this.verifyHeadAndReadback(m, key, objectKey, head, authority);
        }
        finally {
            this.busy = false;
        }
    }
    async publish(input, localReceipt, readPart, allowed) {
        requireOk(!this.busy, 'LARGE_PUBLICATION_BUSY');
        this.busy = true;
        try {
            const m = (0, large_artifact_manifest_1.normalizeLargeArtifactManifest)(input), key = (0, large_artifact_manifest_1.largeArtifactTransferKey)(m);
            (0, large_artifact_manifest_1.validateLargeArtifactLocalReceipt)(m, key, localReceipt);
            this.quota.assertDurableReady();
            const limit = Math.min(20 * 1024 * 1024, this.quota.getLimits().maxSingleArtifactBytes);
            requireOk(Number.isSafeInteger(limit) && m.sizeBytes <= limit, 'LARGE_R2_LOGICAL_LIMIT');
            const objectKey = 'large-v1/' + key + '/payload';
            const authority = () => { this.quota.assertDurableReady(); requireOk(allowed() === true, 'LARGE_ARTIFACT_ATTEMPT_FENCED'); };
            const getHead = async () => {
                authority();
                await this.quota.reserveGet();
                authority();
                const value = await this.bucket.head(objectKey);
                authority();
                return value;
            };
            let head = await getHead();
            if (!head) {
                // Reservation persists before any object write. Failed or uncertain PUT
                // never releases accounting automatically. Conditional PUT cannot replace data.
                await this.quota.reservePut(m.sizeBytes);
                authority();
                const { readable, writable } = this.fixedStream(m.sizeBytes);
                const writer = writable.getWriter();
                const abort = async () => {
                    // If PUT failed before taking the readable side, cancel it to
                    // unblock a producer waiting on stream backpressure.
                    try {
                        if (!readable.locked)
                            await readable.cancel('LARGE_PUBLICATION_ABORTED');
                    }
                    catch { }
                    try {
                        await writer.abort('LARGE_PUBLICATION_ABORTED');
                    }
                    catch { }
                };
                const produce = async () => {
                    const total = (0, crypto_1.createHash)('sha256');
                    for (let i = 0; i < m.partsSha.length; i++) {
                        authority();
                        const part = await readPart(i);
                        authority();
                        requireOk(part instanceof Uint8Array && part.byteLength === Math.min(large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, m.sizeBytes - i * large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES), 'LARGE_R2_PART_INTEGRITY');
                        const bytes = new Uint8Array(part);
                        requireOk(digest(bytes) === m.partsSha[i], 'LARGE_R2_PART_INTEGRITY');
                        total.update(bytes);
                        await writer.write(bytes);
                    }
                    authority();
                    requireOk(total.digest('hex') === m.sha256, 'LARGE_R2_PAYLOAD_INTEGRITY');
                    await writer.close();
                };
                const pumping = produce().catch(async (err) => { await abort(); throw err; });
                const putting = Promise.resolve().then(() => this.bucket.put(objectKey, readable, {
                    onlyIf: { etagDoesNotMatch: '*' }, sha256: m.sha256,
                    httpMetadata: { contentType: 'application/octet-stream' },
                    customMetadata: { transferKey: key, sha256: m.sha256 }
                })).then(value => { requireOk(value, 'LARGE_R2_CONDITIONAL_CONFLICT'); return value; });
                try {
                    await Promise.all([pumping, putting]);
                }
                catch (err) {
                    await abort();
                    await Promise.allSettled([pumping, putting]);
                    throw err;
                }
                finally {
                    writer.releaseLock();
                }
                authority();
                head = await getHead();
            }
            // No task success, public artifact ID, or cleanup permission yet.
            return await this.verifyHeadAndReadback(m, key, objectKey, head, authority);
        }
        finally {
            this.busy = false;
        }
    }
}
exports.R2LargeArtifactPublisher = R2LargeArtifactPublisher;
