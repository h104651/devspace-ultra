"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.prepareVerifiedArtifactBatch = prepareVerifiedArtifactBatch;
exports.sameVerifiedArtifact = sameVerifiedArtifact;
exports.persistArtifactSnapshot = persistArtifactSnapshot;
exports.verifiedArtifactPath = verifiedArtifactPath;
exports.persistVerifiedArtifactFile = persistVerifiedArtifactFile;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const crypto = __importStar(require("crypto"));
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
function validId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
// Internal trusted gateway publication contract. Remote messages must be
// validated against the exact task attempt and approved receipt before use.
function prepareVerifiedArtifactBatch(batch, maxSizeBytes) {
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
        const metadata = {
            id: 'art-staged-' + key + '-' + String(index).padStart(2, '0'),
            taskId: batch.taskId, name: file.name, type: 'binary', mimeType: 'application/octet-stream',
            sizeBytes: bytes.length, sha256: file.sha256, createdAt: batch.createdAt
        };
        return { metadata, bytes };
    });
}
function sameVerifiedArtifact(expected, actual) {
    return expected.id === actual.id && expected.taskId === actual.taskId && expected.name === actual.name &&
        expected.type === actual.type && expected.mimeType === actual.mimeType && expected.sizeBytes === actual.sizeBytes &&
        expected.sha256 === actual.sha256 && expected.createdAt === actual.createdAt && expected.storedPath === actual.storedPath;
}
function directDirectory(dir) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(path.resolve(dir), fs.realpathSync(dir)) !== '') {
        throw new Error('VERIFIED_ARTIFACT_STORAGE_DENIED');
    }
}
function existingRegular(file) {
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
            path.relative(path.resolve(file), fs.realpathSync(file)) !== '') {
            throw new Error('VERIFIED_ARTIFACT_STORAGE_DENIED');
        }
        return true;
    }
    catch (error) {
        if (error?.code === 'ENOENT')
            return false;
        throw error;
    }
}
function persistArtifactSnapshot(file, bytes) {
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
function verifiedArtifactPath(baseDir, metadata) {
    const root = path.resolve(baseDir);
    return path.join(root, metadata.taskId, metadata.id + '_' + metadata.name);
}
function persistVerifiedArtifactFile(baseDir, metadata, bytes) {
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
