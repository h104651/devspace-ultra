"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LARGE_ARTIFACT_PROTOCOL_VERSION = exports.LARGE_ARTIFACT_MIN_BYTES = exports.LARGE_ARTIFACT_CLOUD_MAX_BYTES = exports.LARGE_ARTIFACT_MAX_BYTES = exports.LARGE_ARTIFACT_PART_SLICE_BYTES = exports.LARGE_ARTIFACT_PART_BYTES = void 0;
exports.largeArtifactId = largeArtifactId;
exports.validLargeArtifactName = validLargeArtifactName;
exports.validLargeArtifactLimit = validLargeArtifactLimit;
exports.validLargeArtifactCloudLimit = validLargeArtifactCloudLimit;
exports.normalizeLargeArtifactManifest = normalizeLargeArtifactManifest;
exports.largeArtifactTransferKey = largeArtifactTransferKey;
exports.bindLargeArtifactOffer = bindLargeArtifactOffer;
exports.validateLargeArtifactLocalReceipt = validateLargeArtifactLocalReceipt;
const crypto_1 = require("crypto");
exports.LARGE_ARTIFACT_PART_BYTES = 1024 * 1024;
exports.LARGE_ARTIFACT_PART_SLICE_BYTES = 512 * 1024;
exports.LARGE_ARTIFACT_MAX_BYTES = 512 * exports.LARGE_ARTIFACT_PART_BYTES;
exports.LARGE_ARTIFACT_CLOUD_MAX_BYTES = 20 * exports.LARGE_ARTIFACT_PART_BYTES;
exports.LARGE_ARTIFACT_MIN_BYTES = 16 * exports.LARGE_ARTIFACT_PART_BYTES + 1;
exports.LARGE_ARTIFACT_PROTOCOL_VERSION = 'large-v1';
const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const validSha = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function deny() { throw new Error('LARGE_ARTIFACT_MANIFEST_DENIED'); }
function largeArtifactId(key) {
    if (!validSha(key))
        deny();
    return 'art-large-' + key;
}
function validLargeArtifactName(v) {
    return typeof v === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,179}$/.test(v) && !v.endsWith('.') &&
        !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(v);
}
function validLargeArtifactLimit(v) {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= exports.LARGE_ARTIFACT_MIN_BYTES && v <= exports.LARGE_ARTIFACT_MAX_BYTES;
}
function validLargeArtifactCloudLimit(v) {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= exports.LARGE_ARTIFACT_MIN_BYTES && v <= exports.LARGE_ARTIFACT_CLOUD_MAX_BYTES;
}
function normalizeLargeArtifactManifest(m) {
    if (!m || ![m.taskId, m.deviceId, m.sessionId, m.attemptId].every(validId) ||
        typeof m.policyRevision !== 'string' || !/^[a-f0-9]{32}$/.test(m.policyRevision) ||
        typeof m.batchId !== 'string' || !/^large-[a-f0-9]{32}$/.test(m.batchId) || !validLargeArtifactName(m.name) ||
        !validLargeArtifactLimit(m.sizeBytes) || !validSha(m.sha256) || !Array.isArray(m.partsSha) ||
        m.partsSha.length !== Math.ceil(m.sizeBytes / exports.LARGE_ARTIFACT_PART_BYTES) || !Array.from(m.partsSha).every(validSha))
        deny();
    return { taskId: m.taskId, deviceId: m.deviceId, sessionId: m.sessionId, attemptId: m.attemptId,
        policyRevision: m.policyRevision, batchId: m.batchId, name: m.name, sizeBytes: m.sizeBytes, sha256: m.sha256, partsSha: [...m.partsSha] };
}
function largeArtifactTransferKey(m) {
    return (0, crypto_1.createHash)('sha256').update(JSON.stringify([m.taskId, m.deviceId, m.sessionId, m.attemptId, m.policyRevision, m.batchId])).digest('hex');
}
function bindLargeArtifactOffer(identity, offer) {
    const fields = ['batchId', 'name', 'sizeBytes', 'sha256', 'partsSha'];
    if (!offer || typeof offer !== 'object' || Array.isArray(offer) || Object.keys(offer).length !== fields.length ||
        !fields.every(field => Object.prototype.hasOwnProperty.call(offer, field)))
        deny();
    return normalizeLargeArtifactManifest({ ...identity, ...offer });
}
function validateLargeArtifactLocalReceipt(m, key, receipt) {
    if (!receipt || Object.keys(receipt).length !== 4 || receipt.key !== key || key !== largeArtifactTransferKey(m) ||
        receipt.sizeBytes !== m.sizeBytes || receipt.sha256 !== m.sha256 || receipt.status !== 'verified-local-only')
        throw new Error('LARGE_ARTIFACT_LOCAL_RECEIPT_DENIED');
    return { key, sizeBytes: m.sizeBytes, sha256: m.sha256, status: 'verified-local-only' };
}
