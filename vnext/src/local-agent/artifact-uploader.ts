import type { WebSocket } from 'ws';
import type { DurableTask } from '../types/task';
import type { ArtifactTransferRequest, ArtifactTransferAck } from '../types/gateway';
import type { TaskExecutor } from './task-executor';

export interface StagedArtifactUploadBatch {
    batchId: string;
    onCommitted?: (ack: ArtifactTransferAck) => void;
    files: readonly { name: string; sizeBytes: number; sha256: string; bytes: Uint8Array }[];
}
export interface StagedArtifactAgentBinding {
    execute(executor: TaskExecutor, task: DurableTask, signal?: AbortSignal): Promise<StagedArtifactUploadBatch>;
}
const crypto: typeof import('crypto') = require('crypto');
const CHUNK_BYTES = 65536;
function assertAck(ack: ArtifactTransferAck, request: ArtifactTransferRequest) {
    if (!ack || ack.type !== 'ARTIFACT_ACK' || ack.messageId !== request.messageId ||
        ack.taskId !== request.taskId || ack.attemptId !== request.attemptId || ack.ok !== true ||
        typeof ack.key !== 'string' || !/^[a-f0-9]{64}$/.test(ack.key) ||
        ('key' in request && request.key !== ack.key))
        throw new Error('ARTIFACT_ACK_DENIED');
}
export async function uploadStagedArtifactBatch(task: DurableTask, batch: StagedArtifactUploadBatch, exchange: (request: ArtifactTransferRequest) => Promise<ArtifactTransferAck>, allowed: () => boolean) {
    const approved = task.metadata?.artifactTransfer?.approved;
    if (!task.activeAttemptId || !Array.isArray(approved) || !batch || !/^batch-[a-f0-9]{32}$/.test(batch.batchId) ||
        !Array.isArray(batch.files) || batch.files.length !== approved.length || batch.files.length < 1 || batch.files.length > 32)
        throw new Error('ARTIFACT_UPLOAD_DENIED');
    const identity = [task.taskId, task.targetDeviceId, task.lease?.claimedSessionId, task.activeAttemptId];
    if (!identity.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)))
        throw new Error('ARTIFACT_UPLOAD_DENIED');
    const expectedKey = crypto.createHash('sha256').update(JSON.stringify([...identity, batch.batchId])).digest('hex');
    let total = 0;
    // Snapshot and validate all bytes before the first network message.
    const files = batch.files.map((file, index) => {
        if (!file || file.name !== approved[index] || !(file.bytes instanceof Uint8Array) ||
            file.bytes.byteLength !== file.sizeBytes || file.sizeBytes > 16 * 1024 * 1024 ||
            (total += file.sizeBytes) > 32 * 1024 * 1024)
            throw new Error('ARTIFACT_UPLOAD_DENIED');
        const bytes = Buffer.from(file.bytes);
        if (crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256)
            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        return { name: file.name, sizeBytes: file.sizeBytes, sha256: file.sha256, bytes };
    });
    const common = () => ({ messageId: crypto.randomUUID(), taskId: task.taskId, attemptId: task.activeAttemptId });
    const send = async (request: ArtifactTransferRequest) => {
        if (!allowed())
            throw new Error('ARTIFACT_ATTEMPT_FENCED');
        const ack = await exchange(request);
        if (!allowed())
            throw new Error('ARTIFACT_ATTEMPT_FENCED');
        assertAck(ack, request);
        return ack;
    };
    const begun = await send({ ...common(), type: 'ARTIFACT_BEGIN', batchId: batch.batchId,
        files: files.map(({ bytes, ...file }) => file) });
    const key = begun.key;
    if (key !== expectedKey)
        throw new Error('ARTIFACT_ACK_DENIED');
    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
        const bytes = files[fileIndex].bytes;
        for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
            await send({ ...common(), type: 'ARTIFACT_CHUNK', key, fileIndex, chunkIndex: offset / CHUNK_BYTES,
                data: bytes.subarray(offset, offset + CHUNK_BYTES).toString('base64') });
        }
    }
    const done = await send({ ...common(), type: 'ARTIFACT_FINISH', key });
    if (!Array.isArray(done.artifactIds) || done.artifactIds.length !== files.length ||
        !done.artifactIds.every((id, index) => id === 'art-staged-' + key + '-' + String(index).padStart(2, '0')))
        throw new Error('ARTIFACT_TERMINAL_ACK_DENIED');
    if (batch.onCommitted) {
        try {
            batch.onCommitted(done);
        }
        catch {
            throw new Error('ARTIFACT_LOCAL_CLEANUP_UNCERTAIN');
        }
    }
    return done;
}
// Stop-and-wait with bounded same-request retries. A changed session or policy
// is not a retry: the existing attempt and spool must be reconciled instead.
export async function exchangeArtifactRequest(socket: WebSocket, request: ArtifactTransferRequest, allowed: () => boolean, signal?: AbortSignal, timeoutMs = 15000): Promise<ArtifactTransferAck> {
    for (let attempt = 0; attempt < 3; attempt++) {
        if (!allowed() || signal?.aborted)
            throw new Error('ARTIFACT_ATTEMPT_FENCED');
        const ack = await new Promise<ArtifactTransferAck | undefined>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const cleanup = () => {
                if (timer)
                    clearTimeout(timer);
                socket.off('message', onMessage);
                socket.off('close', onClose);
                signal?.removeEventListener('abort', onClose);
            };
            const onClose = () => {
                cleanup();
                reject(new Error('ARTIFACT_ACK_UNCERTAIN'));
            };
            const onMessage = (data: import('ws').RawData) => {
                let msg;
                try {
                    msg = JSON.parse(data.toString());
                }
                catch {
                    return;
                }
                if (msg?.type !== 'ARTIFACT_ACK' || msg.messageId !== request.messageId ||
                    msg.taskId !== request.taskId || msg.attemptId !== request.attemptId)
                    return;
                cleanup();
                resolve(msg);
            };
            socket.on('message', onMessage);
            socket.on('close', onClose);
            signal?.addEventListener('abort', onClose, { once: true });
            timer = setTimeout(() => { cleanup(); resolve(undefined); }, timeoutMs);
            try {
                if (!allowed() || signal?.aborted) {
                    onClose();
                    return;
                }
                socket.send(JSON.stringify(request));
            }
            catch {
                onClose();
            }
        });
        if (ack) {
            if (ack.ok === false && ack.error === 'ARTIFACT_TRANSFER_BUSY' && request.type === 'ARTIFACT_FINISH') {
                await new Promise(resolve => setTimeout(resolve, 250));
                continue;
            }
            return ack;
        }
    }
    throw new Error('ARTIFACT_ACK_UNCERTAIN');
}
