import type { ArtifactTransferCoordinator } from './artifact-transfer-coordinator';
import type { ArtifactTransferRequest, ArtifactTransferAck } from '../types/gateway';
import type { ArtifactAttemptIdentity } from '../storage/task-store';

// Use the same bounded protocol in Node and Cloudflare. Never return arbitrary
// backend exception text, paths, credentials, or untrusted message fields.
export function isArtifactTransferRequest(message: any): message is ArtifactTransferRequest {
    return !!message && ['ARTIFACT_BEGIN', 'ARTIFACT_CHUNK', 'ARTIFACT_FINISH'].includes(message.type);
}
function validId(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export async function handleArtifactTransferMessage(coordinator: ArtifactTransferCoordinator | undefined, message: ArtifactTransferRequest, session: Omit<ArtifactAttemptIdentity, 'taskId' | 'attemptId'>, allowed: () => boolean): Promise<ArtifactTransferAck> {
    const ack: ArtifactTransferAck = { type: 'ARTIFACT_ACK', messageId: validId(message.messageId) ? message.messageId : '',
        taskId: validId(message.taskId) ? message.taskId : '', attemptId: validId(message.attemptId) ? message.attemptId : '', ok: false };
    try {
        if (!coordinator || !allowed() || !session.policyRevision || !ack.messageId || !ack.taskId || !ack.attemptId)
            throw new Error('ARTIFACT_ATTEMPT_FENCED');
        const identity = { ...session, taskId: ack.taskId, attemptId: ack.attemptId };
        const common = ['type', 'messageId', 'taskId', 'attemptId'];
        const specific = message.type === 'ARTIFACT_BEGIN' ? ['batchId', 'files'] :
            message.type === 'ARTIFACT_CHUNK' ? ['key', 'fileIndex', 'chunkIndex', 'data'] : ['key'];
        if (Object.keys(message).length !== common.length + specific.length ||
            ![...common, ...specific].every(key => Object.prototype.hasOwnProperty.call(message, key)))
            throw new Error('ARTIFACT_PROTOCOL_DENIED');
        if (message.type === 'ARTIFACT_BEGIN') {
            if (!Array.isArray(message.files) || message.files.length < 1 || message.files.length > 32 ||
                message.files.some(file => !file || Object.keys(file).length !== 3 ||
                    !['name', 'sizeBytes', 'sha256'].every(key => Object.prototype.hasOwnProperty.call(file, key))))
                throw new Error('ARTIFACT_PROTOCOL_DENIED');
            ack.key = coordinator.begin(identity, message.batchId, message.files);
        }
        else {
            if (typeof message.key !== 'string' || !/^[a-f0-9]{64}$/.test(message.key))
                throw new Error('ARTIFACT_PROTOCOL_DENIED');
            ack.key = message.key;
            if (message.type === 'ARTIFACT_CHUNK')
                coordinator.put(identity, message.key, message.fileIndex, message.chunkIndex, message.data);
            else {
                const result = await coordinator.finish(identity, message.key, allowed);
                ack.artifactIds = result.receipt.artifactIds;
                ack.cleanupPending = result.cleanupPending;
            }
        }
        ack.ok = true;
    }
    catch (error) {
        const code = error instanceof Error ? error.message : '';
        ack.error = /^ARTIFACT_[A-Z_]{1,64}$/.test(code) ? code : 'ARTIFACT_TRANSFER_FAILED';
    }
    return ack;
}
