import type { ArtifactAttemptIdentity, TaskStore } from '../storage/task-store';
import { bindLargeArtifactOffer, LargeArtifactManifest, LargeArtifactOffer, LargeArtifactLocalReceipt,
    LARGE_ARTIFACT_PART_BYTES, validateLargeArtifactLocalReceipt } from '../storage/large-artifact-manifest';
import type { LargePublicationReceipt, R2LargeArtifactPublisher } from '../cloudflare/large-artifact-publication';

// Trusted storage adapter only. A verified-local-only receipt is NOT a durable
// task completion, remote publication, or permission to delete an Agent spool.
export interface LargeArtifactReservationStore {
    begin(m: LargeArtifactManifest, allowed: (m: LargeArtifactManifest) => boolean): Promise<string>;
    put(key: string, index: number, bytes: Uint8Array, allowed: (m: LargeArtifactManifest) => boolean): Promise<void>;
    missing(key: string, allowed: (m: LargeArtifactManifest) => boolean): Promise<number[]>;
    finish(key: string, allowed: (m: LargeArtifactManifest) => boolean): Promise<LargeArtifactLocalReceipt>;
    readVerifiedPart?(key: string, index: number, allowed: (m: LargeArtifactManifest) => boolean): Promise<Uint8Array>;
}
export class LargeArtifactTransferCoordinator {
    constructor(private readonly tasks: Pick<TaskStore, 'bindLargeArtifactTransfer' | 'getBoundLargeArtifactManifest' | 'ownsBoundLargeArtifactTransfer'>,
        private readonly storage: LargeArtifactReservationStore,
        private readonly sessionAllowed: (identity: ArtifactAttemptIdentity) => boolean,
        private readonly publisher?: Pick<R2LargeArtifactPublisher, 'publish'>) { }
    private allowed(identity: ArtifactAttemptIdentity, socketAllowed: () => boolean) {
        if (!socketAllowed() || !this.sessionAllowed(identity)) throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
    }
    private authority(identity: ArtifactAttemptIdentity, key: string, socketAllowed: () => boolean) {
        return (m: LargeArtifactManifest) => socketAllowed() && this.sessionAllowed(identity) && this.tasks.ownsBoundLargeArtifactTransfer(identity, key, m);
    }
    async begin(identity: ArtifactAttemptIdentity, offer: LargeArtifactOffer, socketAllowed: () => boolean) {
        this.allowed(identity, socketAllowed);
        const manifest = bindLargeArtifactOffer(identity, offer);
        const key = this.tasks.bindLargeArtifactTransfer(identity, manifest);
        const authority = this.authority(identity, key, socketAllowed);
        if (!authority(manifest) || await this.storage.begin(manifest, authority) !== key || !authority(manifest))
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        const missing = await this.storage.missing(key, authority);
        if (!authority(manifest)) throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        if (!Array.isArray(missing) || missing.length > manifest.partsSha.length ||
            !Array.from(missing).every((n, i) => Number.isInteger(n) && n >= 0 && n < manifest.partsSha.length && (i === 0 || n > missing[i - 1])))
            throw new Error('LARGE_ARTIFACT_MISSING_DENIED');
        return { key, missing: [...missing] };
    }
    async put(identity: ArtifactAttemptIdentity, key: string, index: number, bytes: Uint8Array, socketAllowed: () => boolean) {
        this.allowed(identity, socketAllowed);
        const m = this.tasks.getBoundLargeArtifactManifest(identity, key);
        const authority = this.authority(identity, key, socketAllowed);
        if (!(bytes instanceof Uint8Array) || !Number.isInteger(index) || index < 0 || index >= m.partsSha.length ||
            bytes.byteLength !== Math.min(LARGE_ARTIFACT_PART_BYTES, m.sizeBytes - index * LARGE_ARTIFACT_PART_BYTES))
            throw new Error('LARGE_ARTIFACT_PART_DENIED');
        await this.storage.put(key, index, bytes, authority);
        if (!authority(m)) throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
    }
    async verifyLocal(identity: ArtifactAttemptIdentity, key: string, socketAllowed: () => boolean): Promise<LargeArtifactLocalReceipt> {
        this.allowed(identity, socketAllowed);
        const m = this.tasks.getBoundLargeArtifactManifest(identity, key);
        const authority = this.authority(identity, key, socketAllowed);
        const receipt = await this.storage.finish(key, authority);
        if (!authority(m)) throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        return validateLargeArtifactLocalReceipt(m, key, receipt);
    }
    // Internal publication only: this is not the terminal task receipt.
    async publishR2(identity: ArtifactAttemptIdentity, key: string, socketAllowed: () => boolean): Promise<LargePublicationReceipt> {
        this.allowed(identity, socketAllowed);
        if (!this.publisher || !this.storage.readVerifiedPart) throw new Error('LARGE_R2_PUBLICATION_UNAVAILABLE');
        const m = this.tasks.getBoundLargeArtifactManifest(identity, key);
        const authority = this.authority(identity, key, socketAllowed);
        const local = await this.verifyLocal(identity, key, socketAllowed);
        if (!authority(m)) throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        const receipt = await this.publisher.publish(m, local, index => this.storage.readVerifiedPart!(key, index, authority), () => authority(m));
        if (!authority(m)) throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        if (!receipt || Object.keys(receipt).length !== 4 || receipt.key !== key || receipt.sizeBytes !== m.sizeBytes ||
            receipt.sha256 !== m.sha256 || receipt.status !== 'verified-r2-only') throw new Error('LARGE_R2_RECEIPT_DENIED');
        return { key, sizeBytes: m.sizeBytes, sha256: m.sha256, status: 'verified-r2-only' };
    }
}
