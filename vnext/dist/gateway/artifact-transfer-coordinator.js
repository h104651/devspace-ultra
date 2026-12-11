"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ArtifactTransferCoordinator = void 0;
const artifact_chunks_1 = require("./../storage/artifact-chunks");
// Identity is derived by the authenticated gateway, not by the remote message.
// sessionAllowed must recheck current session/socket and policy authority.
class ArtifactTransferCoordinator {
    tasks;
    chunks;
    artifacts;
    sessionAllowed;
    finishing = new Set();
    finishingTasks = new Set();
    constructor(tasks, chunks, artifacts, sessionAllowed) {
        this.tasks = tasks;
        this.chunks = chunks;
        this.artifacts = artifacts;
        this.sessionAllowed = sessionAllowed;
    }
    isTaskPublishing(taskId) {
        return this.finishingTasks.has(taskId);
    }
    assertLive(identity) {
        if (!this.sessionAllowed(identity) || !this.tasks.ownsArtifactAttempt(identity))
            throw new Error('ARTIFACT_ATTEMPT_FENCED');
    }
    begin(identity, batchId, files) {
        this.assertLive(identity);
        const task = this.tasks.getTask(identity.taskId);
        const manifest = (0, artifact_chunks_1.normalizeArtifactTransferManifest)({
            taskId: identity.taskId, deviceId: identity.deviceId, sessionId: identity.sessionId,
            attemptId: identity.attemptId, batchId, createdAt: task.createdAt, files
        });
        const key = this.tasks.bindArtifactTransfer(identity, manifest);
        if (this.chunks.reserve(manifest) !== key)
            throw new Error('ARTIFACT_TRANSFER_STORAGE_UNCERTAIN');
        return key;
    }
    bound(identity, key) {
        this.assertLive(identity);
        const manifest = this.chunks.manifest(key);
        if (!this.tasks.ownsBoundArtifactTransfer(identity, key, manifest))
            throw new Error('ARTIFACT_ATTEMPT_FENCED');
        return manifest;
    }
    put(identity, key, fileIndex, chunkIndex, encoded) {
        this.bound(identity, key);
        if (this.finishing.has(key))
            throw new Error('ARTIFACT_TRANSFER_BUSY');
        if (typeof encoded !== 'string' || encoded.length < 4 || encoded.length > 87384)
            throw new Error('ARTIFACT_CHUNK_ENCODING_DENIED');
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.length > 65536 || bytes.toString('base64') !== encoded)
            throw new Error('ARTIFACT_CHUNK_ENCODING_DENIED');
        this.chunks.put(key, fileIndex, chunkIndex, bytes);
    }
    async finish(identity, key, socketAllowed = () => true) {
        if (!socketAllowed() || !this.sessionAllowed(identity))
            throw new Error('ARTIFACT_ATTEMPT_FENCED');
        const replay = this.tasks.getVerifiedArtifactReceipt(identity, key);
        if (replay) {
            // The durable receipt authorizes cleanup of only the exact original
            // reservation. An absent reservation is a successful prior cleanup.
            let cleanupPending = false;
            try {
                if (this.chunks.has(key)) {
                    const expected = this.tasks.getTask(identity.taskId)?.metadata?.artifactTransfer?.manifest;
                    if (!expected || JSON.stringify(this.chunks.manifest(key)) !== JSON.stringify(expected))
                        throw new Error('ARTIFACT_TRANSFER_CONFLICT');
                    this.chunks.release(key);
                }
            }
            catch {
                cleanupPending = true;
            }
            return { receipt: replay, cleanupPending };
        }
        const manifest = this.bound(identity, key);
        // One in-flight batch assembly per gateway bounds concurrent memory use.
        if (this.finishing.size > 0)
            throw new Error('ARTIFACT_TRANSFER_BUSY');
        this.finishing.add(key);
        this.finishingTasks.add(identity.taskId);
        try {
            const batch = this.chunks.assemble(key);
            const stillAuthorized = () => socketAllowed() && this.sessionAllowed(identity) &&
                this.tasks.ownsBoundArtifactTransfer(identity, key, manifest);
            const metadata = await this.artifacts.publishVerifiedBatch(batch, stillAuthorized);
            if (!stillAuthorized())
                throw new Error('ARTIFACT_ATTEMPT_FENCED');
            const receipt = this.tasks.completeVerifiedArtifactTask(identity, key, manifest, metadata);
            // Receipt is durable before release. Failed cleanup is not a reason to replay work.
            let cleanupPending = false;
            try {
                this.chunks.release(key);
            }
            catch {
                cleanupPending = true;
            }
            return { receipt, cleanupPending };
        }
        finally {
            this.finishing.delete(key);
            this.finishingTasks.delete(identity.taskId);
        }
    }
}
exports.ArtifactTransferCoordinator = ArtifactTransferCoordinator;
