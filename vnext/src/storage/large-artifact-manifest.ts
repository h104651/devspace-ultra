import { createHash } from 'crypto';

export const LARGE_ARTIFACT_PART_BYTES = 1024 * 1024;
export const LARGE_ARTIFACT_PART_SLICE_BYTES = 512 * 1024;
export const LARGE_ARTIFACT_MAX_BYTES = 512 * LARGE_ARTIFACT_PART_BYTES;
export const LARGE_ARTIFACT_CLOUD_MAX_BYTES = 20 * LARGE_ARTIFACT_PART_BYTES;
export const LARGE_ARTIFACT_MIN_BYTES = 16 * LARGE_ARTIFACT_PART_BYTES + 1;
export const LARGE_ARTIFACT_PROTOCOL_VERSION = 'large-v1' as const;
export interface LargeArtifactManifest {
    taskId: string; deviceId: string; sessionId: string; attemptId: string; policyRevision: string;
    batchId: string; name: string; sizeBytes: number; sha256: string; partsSha: string[];
}
export type LargeArtifactOffer = Pick<LargeArtifactManifest, 'batchId' | 'name' | 'sizeBytes' | 'sha256' | 'partsSha'>;
export interface LargeArtifactLocalReceipt { key: string; sizeBytes: number; sha256: string; status: 'verified-local-only' }
export interface LargeArtifactTerminalReceipt {
    key: string;
    mode: 'large-v1';
    protocolVersion: 'large-v1';
    taskId: string;
    deviceId: string;
    sessionId: string;
    attemptId: string;
    policyRevision: string;
    artifactIds: string[];
    sizeBytes: number;
    sha256: string;
    r2Key?: string;
    completedAt: number;
}
const validId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const validSha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function deny(): never { throw new Error('LARGE_ARTIFACT_MANIFEST_DENIED'); }
export function largeArtifactId(key: string): string {
    if (!validSha(key)) deny();
    return 'art-large-' + key;
}
export function validLargeArtifactName(v: unknown): v is string {
    return typeof v === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,179}$/.test(v) && !v.endsWith('.') &&
        !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(v);
}
export function validLargeArtifactLimit(v: unknown): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= LARGE_ARTIFACT_MIN_BYTES && v <= LARGE_ARTIFACT_MAX_BYTES;
}
export function validLargeArtifactCloudLimit(v: unknown): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= LARGE_ARTIFACT_MIN_BYTES && v <= LARGE_ARTIFACT_CLOUD_MAX_BYTES;
}
export function normalizeLargeArtifactManifest(m: LargeArtifactManifest): LargeArtifactManifest {
    if (!m || ![m.taskId, m.deviceId, m.sessionId, m.attemptId].every(validId) ||
        typeof m.policyRevision !== 'string' || !/^[a-f0-9]{32}$/.test(m.policyRevision) ||
        typeof m.batchId !== 'string' || !/^large-[a-f0-9]{32}$/.test(m.batchId) || !validLargeArtifactName(m.name) ||
        !validLargeArtifactLimit(m.sizeBytes) || !validSha(m.sha256) || !Array.isArray(m.partsSha) ||
        m.partsSha.length !== Math.ceil(m.sizeBytes / LARGE_ARTIFACT_PART_BYTES) || !Array.from(m.partsSha).every(validSha)) deny();
    return { taskId: m.taskId, deviceId: m.deviceId, sessionId: m.sessionId, attemptId: m.attemptId,
        policyRevision: m.policyRevision, batchId: m.batchId, name: m.name, sizeBytes: m.sizeBytes, sha256: m.sha256, partsSha: [...m.partsSha] };
}
export function largeArtifactTransferKey(m: LargeArtifactManifest): string {
    return createHash('sha256').update(JSON.stringify([m.taskId, m.deviceId, m.sessionId, m.attemptId, m.policyRevision, m.batchId])).digest('hex');
}
export function bindLargeArtifactOffer(identity: Pick<LargeArtifactManifest, 'taskId' | 'deviceId' | 'sessionId' | 'attemptId' | 'policyRevision'>, offer: LargeArtifactOffer): LargeArtifactManifest {
    const fields = ['batchId', 'name', 'sizeBytes', 'sha256', 'partsSha'];
    if (!offer || typeof offer !== 'object' || Array.isArray(offer) || Object.keys(offer).length !== fields.length ||
        !fields.every(field => Object.prototype.hasOwnProperty.call(offer, field))) deny();
    return normalizeLargeArtifactManifest({ ...identity, ...offer });
}
export function validateLargeArtifactLocalReceipt(m: LargeArtifactManifest, key: string, receipt: LargeArtifactLocalReceipt): LargeArtifactLocalReceipt {
    if (!receipt || Object.keys(receipt).length !== 4 || receipt.key !== key || key !== largeArtifactTransferKey(m) ||
        receipt.sizeBytes !== m.sizeBytes || receipt.sha256 !== m.sha256 || receipt.status !== 'verified-local-only')
        throw new Error('LARGE_ARTIFACT_LOCAL_RECEIPT_DENIED');
    return { key, sizeBytes: m.sizeBytes, sha256: m.sha256, status: 'verified-local-only' };
}
