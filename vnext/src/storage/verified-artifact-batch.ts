import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { ArtifactMetadata } from '../types/artifacts';

export interface VerifiedArtifactBatchFile {
    name: string;
    sizeBytes: number;
    sha256: string;
    bytes: Uint8Array;
}
export interface VerifiedArtifactBatch {
    taskId: string;
    deviceId: string;
    sessionId: string;
    attemptId: string;
    batchId: string;
    createdAt: number;
    files: readonly VerifiedArtifactBatchFile[];
}
export type VerifiedArtifactPayloadSink = (metadata: ArtifactMetadata, bytes: Uint8Array) => Promise<void>;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const digest = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');
function validId(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
// Internal trusted gateway publication contract. Remote messages must be
// validated against the exact task attempt and approved receipt before use.
export function prepareVerifiedArtifactBatch(batch: VerifiedArtifactBatch, maxSizeBytes: number): { metadata: ArtifactMetadata; bytes: Buffer }[] {
    if (!batch || ![batch.taskId, batch.deviceId, batch.sessionId, batch.attemptId].every(validId) ||
        typeof batch.batchId !== 'string' || !/^batch-[a-f0-9]{32}$/.test(batch.batchId) ||
        !Number.isSafeInteger(batch.createdAt) || batch.createdAt <= 0 ||
        !Array.isArray(batch.files) || batch.files.length < 1 || batch.files.length > 32) {
        throw new Error('VERIFIED_ARTIFACT_BATCH_DENIED');
    }
    const key = digest(Buffer.from(JSON.stringify([batch.taskId, batch.deviceId, batch.sessionId, batch.attemptId, batch.batchId])));
    let total = 0;
    return batch.files.map((file, index) => {
        if (!file || typeof file.name !== 'string' || !/^[A-Za-z0-9_.-]{1,180}$/.test(file.name) ||
            file.name === '.' || file.name === '..' || file.name.endsWith('.') ||
            /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(file.name) ||
            !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 ||
            file.sizeBytes > Math.min(MAX_FILE_BYTES, maxSizeBytes) ||
            !(file.bytes instanceof Uint8Array) || file.bytes.byteLength !== file.sizeBytes ||
            typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
            throw new Error('VERIFIED_ARTIFACT_FILE_DENIED');
        }
        total += file.sizeBytes;
        if (total > MAX_BATCH_BYTES)
            throw new Error('VERIFIED_ARTIFACT_BATCH_LIMIT');
        const bytes = Buffer.from(file.bytes);
        if (digest(bytes) !== file.sha256)
            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        const metadata: ArtifactMetadata = {
            id: 'art-staged-' + key + '-' + String(index).padStart(2, '0'),
            taskId: batch.taskId, name: file.name, type: 'binary', mimeType: 'application/octet-stream',
            sizeBytes: bytes.length, sha256: file.sha256, createdAt: batch.createdAt
        };
        return { metadata, bytes };
    });
}
export function sameVerifiedArtifact(expected: ArtifactMetadata, actual: ArtifactMetadata): boolean {
    return expected.id === actual.id && expected.taskId === actual.taskId && expected.name === actual.name &&
        expected.type === actual.type && expected.mimeType === actual.mimeType && expected.sizeBytes === actual.sizeBytes &&
        expected.sha256 === actual.sha256 && expected.createdAt === actual.createdAt && expected.storedPath === actual.storedPath;
}
function directDirectory(dir: string): void {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(path.resolve(dir), fs.realpathSync(dir)) !== '') {
        throw new Error('VERIFIED_ARTIFACT_STORAGE_DENIED');
    }
}
function existingRegular(file: string): boolean {
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
            path.relative(path.resolve(file), fs.realpathSync(file)) !== '') {
            throw new Error('VERIFIED_ARTIFACT_STORAGE_DENIED');
        }
        return true;
    }
    catch (error: any) {
        if (error?.code === 'ENOENT')
            return false;
        throw error;
    }
}
export function persistArtifactSnapshot(file: string, bytes: Buffer): void {
    const dir = path.dirname(file);
    directDirectory(dir);
    existingRegular(file);
    const temporary = file + '.tmp-' + crypto.randomBytes(12).toString('hex');
    try {
        const fd = fs.openSync(temporary, 'wx', 0o600);
        try {
            fs.writeFileSync(fd, bytes);
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temporary, file);
        if (process.platform !== 'win32') {
            const dirFd = fs.openSync(dir, 'r');
            try {
                fs.fsyncSync(dirFd);
            }
            finally {
                fs.closeSync(dirFd);
            }
        }
    }
    finally {
        try {
            fs.unlinkSync(temporary);
        }
        catch { }
    }
}
export function verifiedArtifactPath(baseDir: string, metadata: ArtifactMetadata): string {
    const root = path.resolve(baseDir);
    return path.join(root, metadata.taskId, metadata.id + '_' + metadata.name);
}
export function verifyExistingVerifiedArtifactFile(baseDir: string, metadata: ArtifactMetadata): void {
    directDirectory(path.resolve(baseDir));
    const file = verifiedArtifactPath(baseDir, metadata);
    if (metadata.storedPath && path.resolve(metadata.storedPath) !== path.resolve(file)) {
        throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
    }
    const dir = path.dirname(file);
    try {
        directDirectory(dir);
    } catch {
        throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
    }
    let exists = false;
    try {
        exists = existingRegular(file);
    } catch {
        throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
    }
    if (!exists) {
        throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
    }
    const lstat = fs.lstatSync(file);
    const fd = fs.openSync(file, 'r');
    try {
        const fstat = fs.fstatSync(fd);
        if (fstat.dev !== lstat.dev || fstat.ino !== lstat.ino || fstat.nlink !== 1 || fstat.size !== metadata.sizeBytes) {
            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        }
        const hash = crypto.createHash('sha256');
        const chunk = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, metadata.sizeBytes)));
        let offset = 0;
        while (offset < metadata.sizeBytes) {
            const toRead = Math.min(chunk.length, metadata.sizeBytes - offset);
            const read = fs.readSync(fd, chunk, 0, toRead, offset);
            if (read <= 0) {
                throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
            }
            hash.update(chunk.subarray(0, read));
            offset += read;
        }
        const extra = Buffer.alloc(1);
        if (fs.readSync(fd, extra, 0, 1, offset) !== 0) {
            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        }
        const endStat = fs.fstatSync(fd);
        if (endStat.size !== metadata.sizeBytes || endStat.mtimeMs !== fstat.mtimeMs || endStat.nlink !== 1) {
            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        }
        if (hash.digest('hex') !== metadata.sha256) {
            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        }
    } finally {
        fs.closeSync(fd);
    }
}
export function persistVerifiedArtifactFile(baseDir: string, metadata: ArtifactMetadata, bytes: Buffer): void {
    directDirectory(path.resolve(baseDir));
    const file = verifiedArtifactPath(baseDir, metadata);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    directDirectory(dir);
    // Protected gateway storage, single in-process publisher per attempt.
    // Existing deterministic payloads are reused only if their bytes match.
    if (!existingRegular(file))
        persistArtifactSnapshot(file, bytes);
    if (!existingRegular(file) || fs.statSync(file).size !== metadata.sizeBytes || digest(fs.readFileSync(file)) !== metadata.sha256) {
        throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
    }
}
