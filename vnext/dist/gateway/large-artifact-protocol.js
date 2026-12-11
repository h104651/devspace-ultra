"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isLargeArtifactTransferRequest = isLargeArtifactTransferRequest;
exports.handleLargeArtifactTransferMessage = handleLargeArtifactTransferMessage;
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
const MAX_SLICE_BASE64_CHARS = Math.ceil(large_artifact_manifest_1.LARGE_ARTIFACT_PART_SLICE_BYTES / 3) * 4;
function isLargeArtifactTransferRequest(message) {
    return !!message && ['LARGE_ARTIFACT_BEGIN', 'LARGE_ARTIFACT_PART', 'LARGE_ARTIFACT_FINISH'].includes(message.type);
}
function validId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
function decodeCanonicalSliceBase64(data) {
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_SLICE_BASE64_CHARS || (data.length % 4) !== 0 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
        throw new Error('LARGE_ARTIFACT_PART_DENIED');
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.byteLength < 1 || bytes.byteLength > large_artifact_manifest_1.LARGE_ARTIFACT_PART_SLICE_BYTES || bytes.toString('base64') !== data) {
        throw new Error('LARGE_ARTIFACT_PART_DENIED');
    }
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
async function handleLargeArtifactTransferMessage(coordinator, message, session, allowed) {
    const ack = {
        type: 'LARGE_ARTIFACT_ACK',
        messageId: validId(message?.messageId) ? message.messageId : '',
        taskId: validId(message?.taskId) ? message.taskId : '',
        attemptId: validId(message?.attemptId) ? message.attemptId : '',
        version: large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION,
        ok: false
    };
    try {
        if (!coordinator || !allowed() || !session.policyRevision || !ack.messageId || !ack.taskId || !ack.attemptId) {
            throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
        }
        const identity = { ...session, taskId: ack.taskId, attemptId: ack.attemptId };
        const common = ['type', 'messageId', 'taskId', 'attemptId'];
        const specific = message.type === 'LARGE_ARTIFACT_BEGIN'
            ? ['version', 'offer']
            : message.type === 'LARGE_ARTIFACT_PART'
                ? ['key', 'partIndex', 'sliceIndex', 'sliceCount', 'data']
                : ['key'];
        const keys = Object.keys(message);
        if (keys.length !== common.length + specific.length ||
            ![...common, ...specific].every(key => Object.prototype.hasOwnProperty.call(message, key))) {
            throw new Error('LARGE_ARTIFACT_PROTOCOL_DENIED');
        }
        if (message.type === 'LARGE_ARTIFACT_BEGIN') {
            if (message.version !== large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION) {
                throw new Error('LARGE_ARTIFACT_VERSION_UNSUPPORTED');
            }
            const began = await coordinator.begin(identity, message.offer, allowed);
            ack.key = began.key;
            ack.missing = began.missing;
        }
        else {
            if (typeof message.key !== 'string' || !/^[a-f0-9]{64}$/.test(message.key)) {
                throw new Error('LARGE_ARTIFACT_PROTOCOL_DENIED');
            }
            ack.key = message.key;
            if (message.type === 'LARGE_ARTIFACT_PART') {
                const bytes = decodeCanonicalSliceBase64(message.data);
                await coordinator.putSlice(identity, message.key, message.partIndex, message.sliceIndex, message.sliceCount, bytes, allowed);
                ack.partIndex = message.partIndex;
                ack.sliceIndex = message.sliceIndex;
            }
            else {
                const result = await coordinator.finishAndCommit(identity, message.key, allowed);
                ack.artifactIds = result.receipt.artifactIds;
                ack.receipt = result.receipt;
                ack.cleanupPending = result.cleanupPending;
            }
        }
        ack.ok = true;
    }
    catch (error) {
        const code = (error instanceof Error ? error.message : '').split(':')[0].trim();
        if (!/^(?:LARGE_(?:ARTIFACT|R2|TRANSFER)_[A-Z0-9_]{1,64}|R2_USAGE_LIMIT_EXCEEDED|R2_ACCOUNTING_UNAVAILABLE)$/.test(code)) {
            console.warn('[LARGE_ARTIFACT_PROTOCOL] Unexpected error:', code || error);
            ack.error = 'LARGE_ARTIFACT_TRANSFER_FAILED';
        }
        else {
            ack.error = code;
        }
    }
    return ack;
}
