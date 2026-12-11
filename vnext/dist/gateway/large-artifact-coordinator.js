"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LargeArtifactTransferCoordinator = void 0;
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
class LargeArtifactTransferCoordinator {
    tasks;
    storage;
    sessionAllowed;
    publisher;
    artifacts;
    isArtifactR2Cleaned;
    isArtifactR2CleanupInFlight;
    finishing = new Set();
    constructor(tasks, storage, sessionAllowed, publisher, artifacts, isArtifactR2Cleaned, isArtifactR2CleanupInFlight) {
        this.tasks = tasks;
        this.storage = storage;
        this.sessionAllowed = sessionAllowed;
        this.publisher = publisher;
        this.artifacts = artifacts;
        this.isArtifactR2Cleaned = isArtifactR2Cleaned;
        this.isArtifactR2CleanupInFlight = isArtifactR2CleanupInFlight;
    }
    isKeyPublishing(key) {
        return this.finishing.has(key);
    }
    allowed(identity, socketAllowed) {
        if (!socketAllowed() || !this.sessionAllowed(identity))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
    }
    authority(identity, key, socketAllowed) {
        return (m) => socketAllowed() && this.sessionAllowed(identity) && this.tasks.ownsBoundLargeArtifactTransfer(identity, key, m);
    }
    async begin(identity, offer, socketAllowed) {
        this.allowed(identity, socketAllowed);
        const manifest = (0, large_artifact_manifest_1.bindLargeArtifactOffer)(identity, offer);
        const key = this.tasks.bindLargeArtifactTransfer(identity, manifest);
        const authority = this.authority(identity, key, socketAllowed);
        if (!authority(manifest) || await this.storage.begin(manifest, authority) !== key || !authority(manifest))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        const missing = await this.storage.missing(key, authority);
        if (!authority(manifest))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        if (!Array.isArray(missing) || missing.length > manifest.partsSha.length ||
            !Array.from(missing).every((n, i) => Number.isInteger(n) && n >= 0 && n < manifest.partsSha.length && (i === 0 || n > missing[i - 1])))
            throw new Error('LARGE_ARTIFACT_MISSING_DENIED');
        return { key, missing: [...missing] };
    }
    async put(identity, key, index, bytes, socketAllowed) {
        this.allowed(identity, socketAllowed);
        const m = this.tasks.getBoundLargeArtifactManifest(identity, key);
        const authority = this.authority(identity, key, socketAllowed);
        if (!(bytes instanceof Uint8Array) || !Number.isInteger(index) || index < 0 || index >= m.partsSha.length ||
            bytes.byteLength !== Math.min(large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, m.sizeBytes - index * large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES))
            throw new Error('LARGE_ARTIFACT_PART_DENIED');
        await this.storage.put(key, index, bytes, authority);
        if (!authority(m))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
    }
    async putSlice(identity, key, partIndex, sliceIndex, sliceCount, bytes, socketAllowed) {
        this.allowed(identity, socketAllowed);
        const m = this.tasks.getBoundLargeArtifactManifest(identity, key);
        const authority = this.authority(identity, key, socketAllowed);
        if (this.finishing.has(key))
            throw new Error('LARGE_TRANSFER_BUSY');
        if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= m.partsSha.length)
            throw new Error('LARGE_ARTIFACT_PART_DENIED');
        const partLen = Math.min(large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES, m.sizeBytes - partIndex * large_artifact_manifest_1.LARGE_ARTIFACT_PART_BYTES);
        const expectedSlices = partLen > large_artifact_manifest_1.LARGE_ARTIFACT_PART_SLICE_BYTES ? 2 : 1;
        if (sliceCount !== expectedSlices || !Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= sliceCount) {
            throw new Error('LARGE_ARTIFACT_PART_DENIED');
        }
        const expectedLen = sliceCount === 1 ? partLen : (sliceIndex === 0 ? large_artifact_manifest_1.LARGE_ARTIFACT_PART_SLICE_BYTES : partLen - large_artifact_manifest_1.LARGE_ARTIFACT_PART_SLICE_BYTES);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== expectedLen)
            throw new Error('LARGE_ARTIFACT_PART_DENIED');
        if (this.storage.putSlice) {
            await this.storage.putSlice(key, partIndex, sliceIndex, sliceCount, bytes, authority);
        }
        else {
            if (sliceCount !== 1)
                throw new Error('LARGE_ARTIFACT_SLICE_UNSUPPORTED');
            await this.storage.put(key, partIndex, bytes, authority);
        }
        if (!authority(m))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
    }
    async verifyLocal(identity, key, socketAllowed) {
        this.allowed(identity, socketAllowed);
        const m = this.tasks.getBoundLargeArtifactManifest(identity, key);
        const authority = this.authority(identity, key, socketAllowed);
        const receipt = await this.storage.finish(key, authority);
        if (!authority(m))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        return (0, large_artifact_manifest_1.validateLargeArtifactLocalReceipt)(m, key, receipt);
    }
    // Internal publication only: this is not the terminal task receipt.
    async publishR2(identity, key, socketAllowed) {
        this.allowed(identity, socketAllowed);
        if (!this.publisher || !this.storage.readVerifiedPart)
            throw new Error('LARGE_R2_PUBLICATION_UNAVAILABLE');
        const m = this.tasks.getBoundLargeArtifactManifest(identity, key);
        const authority = this.authority(identity, key, socketAllowed);
        const local = await this.verifyLocal(identity, key, socketAllowed);
        if (!authority(m))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        const receipt = await this.publisher.publish(m, local, index => this.storage.readVerifiedPart(key, index, authority), () => authority(m));
        if (!authority(m))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        if (!receipt || Object.keys(receipt).length !== 4 || receipt.key !== key || receipt.sizeBytes !== m.sizeBytes ||
            receipt.sha256 !== m.sha256 || receipt.status !== 'verified-r2-only')
            throw new Error('LARGE_R2_RECEIPT_DENIED');
        return { key, sizeBytes: m.sizeBytes, sha256: m.sha256, status: 'verified-r2-only' };
    }
    async finishAndCommit(identity, key, socketAllowed) {
        this.allowed(identity, socketAllowed);
        if (this.tasks.getVerifiedLargeArtifactReceipt) {
            const replay = this.tasks.getVerifiedLargeArtifactReceipt(identity, key);
            if (replay) {
                if (this.finishing.size > 0)
                    throw new Error('LARGE_TRANSFER_BUSY');
                const artifactId = replay.artifactIds[0];
                if (this.isArtifactR2CleanupInFlight?.(artifactId)) {
                    throw new Error('LARGE_TRANSFER_BUSY');
                }
                this.finishing.add(key);
                try {
                    if (this.artifacts) {
                        const meta = this.artifacts.getArtifactMetadata(artifactId);
                        if (!meta || meta.taskId !== identity.taskId || meta.sizeBytes !== replay.sizeBytes || meta.sha256 !== replay.sha256) {
                            throw new Error('LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
                        }
                    }
                    if (this.publisher || typeof replay.r2Key === 'string') {
                        if (!this.publisher?.verifyPublished) {
                            throw new Error('LARGE_R2_PUBLICATION_UNAVAILABLE');
                        }
                        if (replay.r2Key !== `large-v1/${key}/payload`) {
                            throw new Error('LARGE_R2_OBJECT_CONFLICT');
                        }
                        if (this.isArtifactR2Cleaned?.(artifactId)) {
                            throw new Error('LARGE_R2_RETENTION_EXPIRED');
                        }
                        if (this.isArtifactR2CleanupInFlight?.(artifactId)) {
                            throw new Error('LARGE_TRANSFER_BUSY');
                        }
                        const m = this.tasks.getVerifiedLargeArtifactManifest?.(identity, key);
                        if (!m || m.sizeBytes !== replay.sizeBytes || m.sha256 !== replay.sha256) {
                            throw new Error('LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
                        }
                        const replayAllowed = () => socketAllowed() && this.sessionAllowed(identity) &&
                            !!this.tasks.getVerifiedLargeArtifactReceipt?.(identity, key) &&
                            !this.isArtifactR2Cleaned?.(artifactId) &&
                            !this.isArtifactR2CleanupInFlight?.(artifactId);
                        await this.publisher.verifyPublished(m, replayAllowed);
                        if (!replayAllowed()) {
                            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
                        }
                    }
                    else {
                        this.artifacts?.verifyLocalVerifiedArtifact?.(artifactId);
                    }
                    let cleanupPending = false;
                    try {
                        if (this.storage.release && (!this.storage.has || await this.storage.has(key))) {
                            await this.storage.release(key);
                        }
                    }
                    catch {
                        cleanupPending = true;
                    }
                    return { receipt: replay, cleanupPending };
                }
                finally {
                    this.finishing.delete(key);
                }
            }
        }
        if (!this.tasks.completeVerifiedLargeArtifactTask || !this.artifacts?.publishVerifiedLargeArtifact || !this.storage.readVerifiedPart) {
            throw new Error('LARGE_R2_PUBLICATION_UNAVAILABLE');
        }
        const m = this.tasks.getBoundLargeArtifactManifest(identity, key);
        const authority = this.authority(identity, key, socketAllowed);
        if (this.finishing.size > 0)
            throw new Error('LARGE_TRANSFER_BUSY');
        if (this.isArtifactR2CleanupInFlight?.((0, large_artifact_manifest_1.largeArtifactId)(key))) {
            throw new Error('LARGE_TRANSFER_BUSY');
        }
        this.finishing.add(key);
        try {
            let r2Key;
            if (this.publisher) {
                await this.publishR2(identity, key, socketAllowed);
                r2Key = `large-v1/${key}/payload`;
            }
            else {
                await this.verifyLocal(identity, key, socketAllowed);
            }
            if (!authority(m))
                throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
            const meta = await this.artifacts.publishVerifiedLargeArtifact(m, key, index => this.storage.readVerifiedPart(key, index, authority), () => authority(m));
            if (meta.id !== (0, large_artifact_manifest_1.largeArtifactId)(key))
                throw new Error('LARGE_R2_RECEIPT_DENIED');
            if (!authority(m))
                throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
            const receipt = this.tasks.completeVerifiedLargeArtifactTask(identity, key, m, meta, r2Key);
            let cleanupPending = false;
            try {
                if (this.storage.release)
                    await this.storage.release(key);
            }
            catch {
                cleanupPending = true;
            }
            return { receipt, cleanupPending };
        }
        finally {
            this.finishing.delete(key);
        }
    }
}
exports.LargeArtifactTransferCoordinator = LargeArtifactTransferCoordinator;
