import type { VerifiedArtifactBatch } from './verified-artifact-batch';

export interface ArtifactTransferManifest {
    taskId: string;
    deviceId: string;
    sessionId: string;
    attemptId: string;
    batchId: string;
    createdAt: number;
    files: readonly { name: string; sizeBytes: number; sha256: string }[];
}
export interface ArtifactChunkStore {
    has(key: string): boolean;
    manifest(key: string): ArtifactTransferManifest;
    reserve(input: ArtifactTransferManifest): string;
    put(key: string, fileIndex: number, chunkIndex: number, bytes: Uint8Array): void;
    assemble(key: string): VerifiedArtifactBatch;
    release(key: string): void;
}
export interface ArtifactChunkSql {
    exec(query: string, ...params: any[]): { toArray(): any[] };
}
const fs: typeof import('fs') = require('fs');
const path: typeof import('path') = require('path');
const crypto: typeof import('crypto') = require('crypto');
const { persistArtifactSnapshot }: typeof import('./verified-artifact-batch') = require('./verified-artifact-batch');
const CHUNK_BYTES = 65536;
const MAX_FILE = 16 * 1024 * 1024;
const MAX_BATCH = 32 * 1024 * 1024;
const MAX_PENDING = 256 * 1024 * 1024;
function denied(): never {
    throw new Error('ARTIFACT_TRANSFER_DENIED');
}
function directory(dir: string) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(path.resolve(dir), fs.realpathSync(dir)) !== '')
        denied();
}
function readRegular(file: string, limit: number): Buffer {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > limit || path.relative(path.resolve(file), fs.realpathSync(file)) !== '')
        denied();
    const bytes = fs.readFileSync(file);
    if (bytes.length !== stat.size)
        denied();
    return bytes;
}
export function normalizeArtifactTransferManifest(input: ArtifactTransferManifest): ArtifactTransferManifest {
    if (!input || ![input.taskId, input.deviceId, input.sessionId, input.attemptId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) ||
        typeof input.batchId !== 'string' || !/^batch-[a-f0-9]{32}$/.test(input.batchId) || !Number.isSafeInteger(input.createdAt) || input.createdAt <= 0 ||
        !Array.isArray(input.files) || input.files.length < 1 || input.files.length > 32)
        denied();
    let total = 0;
    const names = new Set();
    const files = input.files.map(file => {
        if (!file || typeof file.name !== 'string' || !/^[A-Za-z0-9_.-]{1,180}$/.test(file.name) || file.name === '.' || file.name === '..' || file.name.endsWith('.') ||
            /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(file.name) || names.has(file.name.toLowerCase()) ||
            !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 || file.sizeBytes > MAX_FILE || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256))
            denied();
        names.add(file.name.toLowerCase());
        total += file.sizeBytes;
        if (total > MAX_BATCH)
            denied();
        return { name: file.name, sizeBytes: file.sizeBytes, sha256: file.sha256 };
    });
    return { taskId: input.taskId, deviceId: input.deviceId, sessionId: input.sessionId, attemptId: input.attemptId, batchId: input.batchId, createdAt: input.createdAt, files };
}
export function artifactTransferKey(manifest: ArtifactTransferManifest) {
    return crypto.createHash('sha256').update(JSON.stringify([manifest.taskId, manifest.deviceId, manifest.sessionId, manifest.attemptId, manifest.batchId])).digest('hex');
}
// Protected gateway storage: one synchronous owner, no network paths or untrusted filenames.
// The caller must check live attempt authority and approved receipt before each operation.
export class FileArtifactChunkStore implements ArtifactChunkStore {
    private readonly root: string;
    constructor(root: string) {
        this.root = path.resolve(root);
        fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
        directory(this.root);
    }
    private transferDir(key: string) {
        if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))
            denied();
        directory(this.root);
        const dir = path.join(this.root, key);
        directory(dir);
        return dir;
    }
    has(key: string): boolean {
        if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))
            denied();
        directory(this.root);
        try {
            fs.lstatSync(path.join(this.root, key));
        }
        catch (error: any) {
            if (error?.code === 'ENOENT')
                return false;
            throw error;
        }
        this.manifest(key);
        return true;
    }
    manifest(key: string): ArtifactTransferManifest {
        const dir = this.transferDir(key);
        const value = normalizeArtifactTransferManifest(JSON.parse(readRegular(path.join(dir, 'manifest.json'), CHUNK_BYTES).toString('utf8')));
        if (artifactTransferKey(value) !== key)
            denied();
        return value;
    }
    reserve(input: ArtifactTransferManifest) {
        const manifest = normalizeArtifactTransferManifest(input);
        const key = artifactTransferKey(manifest);
        directory(this.root);
        const dir = path.join(this.root, key);
        const encoded = JSON.stringify(manifest);
        if (fs.existsSync(dir)) {
            if (JSON.stringify(this.manifest(key)) !== encoded)
                throw new Error('ARTIFACT_TRANSFER_CONFLICT');
            return key;
        }
        const entries = fs.readdirSync(this.root);
        if (entries.length >= 128)
            throw new Error('ARTIFACT_TRANSFER_QUOTA');
        let total = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
        for (const entry of entries)
            total += this.manifest(entry).files.reduce((sum, file) => sum + file.sizeBytes, 0);
        if (total > MAX_PENDING)
            throw new Error('ARTIFACT_TRANSFER_QUOTA');
        fs.mkdirSync(dir, { mode: 0o700 });
        persistArtifactSnapshot(path.join(dir, 'manifest.json'), Buffer.from(encoded));
        return key;
    }
    private chunkInfo(key: string, fileIndex: number, chunkIndex: number) {
        const manifest = this.manifest(key);
        if (!Number.isSafeInteger(fileIndex) || fileIndex < 0 || fileIndex >= manifest.files.length ||
            !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= Math.ceil(manifest.files[fileIndex].sizeBytes / CHUNK_BYTES))
            denied();
        const size = Math.min(CHUNK_BYTES, manifest.files[fileIndex].sizeBytes - chunkIndex * CHUNK_BYTES);
        return { file: path.join(this.transferDir(key), 'chunk-' + fileIndex + '-' + chunkIndex + '.bin'), size };
    }
    put(key: string, fileIndex: number, chunkIndex: number, bytes: Uint8Array) {
        const info = this.chunkInfo(key, fileIndex, chunkIndex);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== info.size)
            denied();
        const buffer = Buffer.from(bytes);
        if (fs.existsSync(info.file)) {
            if (!readRegular(info.file, info.size).equals(buffer))
                throw new Error('ARTIFACT_CHUNK_CONFLICT');
            return;
        }
        persistArtifactSnapshot(info.file, buffer);
        if (!readRegular(info.file, info.size).equals(buffer))
            throw new Error('ARTIFACT_CHUNK_INTEGRITY_FAILED');
    }
    assemble(key: string): VerifiedArtifactBatch {
        const manifest = this.manifest(key);
        const files = manifest.files.map((file, fileIndex) => {
            const bytes = Buffer.alloc(file.sizeBytes);
            for (let i = 0; i < Math.ceil(file.sizeBytes / CHUNK_BYTES); i++) {
                const info = this.chunkInfo(key, fileIndex, i);
                if (!fs.existsSync(info.file))
                    throw new Error('ARTIFACT_TRANSFER_INCOMPLETE');
                const chunk = readRegular(info.file, info.size);
                if (chunk.length !== info.size)
                    throw new Error('ARTIFACT_CHUNK_INTEGRITY_FAILED');
                chunk.copy(bytes, i * CHUNK_BYTES);
            }
            if (crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256)
                throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
            return { ...file, bytes };
        });
        return { ...manifest, files };
    }
    // Call only after durable publication and task receipt, never on failed verification.
    release(key: string) {
        const dir = this.transferDir(key);
        this.manifest(key);
        fs.rmSync(dir, { recursive: true });
    }
}
// Durable Object SQLite backend; statements execute synchronously under one DO owner.
// Reserve quota before accepting chunks; never expose arbitrary filesystem or R2 keys.
export class SqliteArtifactChunkStore implements ArtifactChunkStore {
    private readonly sql: ArtifactChunkSql;
    constructor(sql: ArtifactChunkSql) {
        this.sql = sql;
        sql.exec('CREATE TABLE IF NOT EXISTS staged_artifact_transfers (transferKey TEXT PRIMARY KEY, manifestJson TEXT NOT NULL, reservedBytes INTEGER NOT NULL CHECK(reservedBytes >= 0 AND reservedBytes <= 33554432))');
        sql.exec('CREATE TABLE IF NOT EXISTS staged_artifact_chunks (transferKey TEXT NOT NULL, fileIndex INTEGER NOT NULL, chunkIndex INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (transferKey, fileIndex, chunkIndex))');
        sql.exec('CREATE TRIGGER IF NOT EXISTS staged_artifact_transfer_cleanup AFTER DELETE ON staged_artifact_transfers BEGIN DELETE FROM staged_artifact_chunks WHERE transferKey = OLD.transferKey; END');
    }
    has(key: string): boolean {
        if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))
            denied();
        return !!this.sql.exec('SELECT transferKey FROM staged_artifact_transfers WHERE transferKey = ?', key).toArray()[0];
    }
    manifest(key: string): ArtifactTransferManifest {
        if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))
            denied();
        const row = this.sql.exec('SELECT manifestJson, reservedBytes FROM staged_artifact_transfers WHERE transferKey = ?', key).toArray()[0];
        if (!row || typeof row.manifestJson !== 'string' || Buffer.byteLength(row.manifestJson) > CHUNK_BYTES)
            denied();
        const value = normalizeArtifactTransferManifest(JSON.parse(row.manifestJson));
        if (artifactTransferKey(value) !== key || value.files.reduce((sum, file) => sum + file.sizeBytes, 0) !== row.reservedBytes)
            denied();
        return value;
    }
    reserve(input: ArtifactTransferManifest) {
        const manifest = normalizeArtifactTransferManifest(input);
        const key = artifactTransferKey(manifest);
        const encoded = JSON.stringify(manifest);
        const bytes = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
        const previous = this.sql.exec('SELECT transferKey FROM staged_artifact_transfers WHERE transferKey = ?', key).toArray()[0];
        if (!previous) {
            this.sql.exec('INSERT INTO staged_artifact_transfers (transferKey, manifestJson, reservedBytes) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM staged_artifact_transfers) < 128 AND (SELECT COALESCE(SUM(reservedBytes), 0) FROM staged_artifact_transfers) + ? <= ?', key, encoded, bytes, bytes, MAX_PENDING);
            if (!this.sql.exec('SELECT transferKey FROM staged_artifact_transfers WHERE transferKey = ?', key).toArray()[0])
                throw new Error('ARTIFACT_TRANSFER_QUOTA');
        }
        if (JSON.stringify(this.manifest(key)) !== encoded)
            throw new Error('ARTIFACT_TRANSFER_CONFLICT');
        return key;
    }
    private size(key: string, fileIndex: number, chunkIndex: number) {
        const manifest = this.manifest(key);
        if (!Number.isSafeInteger(fileIndex) || fileIndex < 0 || fileIndex >= manifest.files.length ||
            !Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= Math.ceil(manifest.files[fileIndex].sizeBytes / CHUNK_BYTES))
            denied();
        return Math.min(CHUNK_BYTES, manifest.files[fileIndex].sizeBytes - chunkIndex * CHUNK_BYTES);
    }
    private read(key: string, fileIndex: number, chunkIndex: number): Buffer | undefined {
        const size = this.size(key, fileIndex, chunkIndex);
        const row = this.sql.exec('SELECT payload FROM staged_artifact_chunks WHERE transferKey = ? AND fileIndex = ? AND chunkIndex = ?', key, fileIndex, chunkIndex).toArray()[0];
        if (!row)
            return undefined;
        if (typeof row.payload !== 'string' || row.payload.length !== Math.ceil(size / 3) * 4)
            denied();
        const bytes = Buffer.from(row.payload, 'base64');
        if (bytes.length !== size || bytes.toString('base64') !== row.payload)
            denied();
        return bytes;
    }
    put(key: string, fileIndex: number, chunkIndex: number, bytes: Uint8Array) {
        const size = this.size(key, fileIndex, chunkIndex);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size)
            denied();
        const buffer = Buffer.from(bytes);
        const previous = this.read(key, fileIndex, chunkIndex);
        if (previous) {
            if (!previous.equals(buffer))
                throw new Error('ARTIFACT_CHUNK_CONFLICT');
            return;
        }
        this.sql.exec('INSERT INTO staged_artifact_chunks (transferKey, fileIndex, chunkIndex, payload) VALUES (?, ?, ?, ?)', key, fileIndex, chunkIndex, buffer.toString('base64'));
        if (!this.read(key, fileIndex, chunkIndex)?.equals(buffer))
            throw new Error('ARTIFACT_CHUNK_INTEGRITY_FAILED');
    }
    assemble(key: string): VerifiedArtifactBatch {
        const manifest = this.manifest(key);
        const files = manifest.files.map((file, fileIndex) => {
            const bytes = Buffer.alloc(file.sizeBytes);
            for (let i = 0; i < Math.ceil(file.sizeBytes / CHUNK_BYTES); i++) {
                const chunk = this.read(key, fileIndex, i);
                if (!chunk)
                    throw new Error('ARTIFACT_TRANSFER_INCOMPLETE');
                chunk.copy(bytes, i * CHUNK_BYTES);
            }
            if (crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256)
                throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
            return { ...file, bytes };
        });
        return { ...manifest, files };
    }
    // The trigger releases reservation and all chunks in the same SQLite statement.
    release(key: string) {
        this.manifest(key);
        this.sql.exec('DELETE FROM staged_artifact_transfers WHERE transferKey = ?', key);
    }
}
