"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LargeArtifactTransferCoordinator = void 0;
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
class LargeArtifactTransferCoordinator {
    tasks;
    storage;
    sessionAllowed;
    publisher;
    constructor(tasks, storage, sessionAllowed, publisher) {
        this.tasks = tasks;
        this.storage = storage;
        this.sessionAllowed = sessionAllowed;
        this.publisher = publisher;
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
}
exports.LargeArtifactTransferCoordinator = LargeArtifactTransferCoordinator;
