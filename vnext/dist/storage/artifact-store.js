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
exports.ArtifactStore = void 0;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const crypto = __importStar(require("crypto"));
const path_sanitizer_1 = require("../security/path-sanitizer");
const verified_artifact_batch_1 = require("./verified-artifact-batch");
class ArtifactStore {
    baseDir;
    metadataFile;
    artifacts = new Map();
    hydratedTaskIds = new Set();
    maxSizeBytes;
    storageAdapter;
    payloadSink;
    verifiedPayloadSink;
    verifiedPublishing = new Set();
    metadataPersistenceFailed = false;
    constructor(storageDir, maxSizeBytes = 50 * 1024 * 1024, storageAdapter, payloadSink, verifiedPayloadSink) {
        this.maxSizeBytes = maxSizeBytes;
        this.storageAdapter = storageAdapter;
        this.payloadSink = payloadSink;
        this.verifiedPayloadSink = verifiedPayloadSink;
        if (storageDir && storageDir !== ':memory:') {
            this.baseDir = path.join(storageDir, 'artifacts');
            this.metadataFile = path.join(storageDir, 'artifacts_metadata.json');
            try {
                if (!fs.existsSync(this.baseDir)) {
                    fs.mkdirSync(this.baseDir, { recursive: true });
                }
                this.load();
            }
            catch { }
        }
    }
    hydrate(artifacts) {
        for (const meta of artifacts || []) {
            if (meta?.id)
                this.artifacts.set(meta.id, meta);
        }
    }
    load() {
        if (this.metadataFile && fs.existsSync(this.metadataFile)) {
            try {
                const data = JSON.parse(fs.readFileSync(this.metadataFile, 'utf-8'));
                for (const meta of data) {
                    this.artifacts.set(meta.id, meta);
                }
            }
            catch (err) {
                this.metadataPersistenceFailed = true;
                console.error('Failed to load artifact metadata:', err);
            }
        }
    }
    save() {
        if (!this.metadataFile)
            return;
        try {
            const list = Array.from(this.artifacts.values());
            if (this.metadataPersistenceFailed)
                throw new Error('ARTIFACT_METADATA_PERSISTENCE_UNAVAILABLE');
            (0, verified_artifact_batch_1.persistArtifactSnapshot)(this.metadataFile, Buffer.from(JSON.stringify(list, null, 2), 'utf-8'));
        }
        catch (err) {
            this.metadataPersistenceFailed = true;
            console.error('Failed to save artifact metadata:', err);
        }
    }
    // Strict staged publication is separate from legacy fire-and-forget saves.
    // The caller must own the live attempt and validate its approved receipt.
    async publishVerifiedBatch(batch, stillAuthorized) {
        const check = () => {
            if (!stillAuthorized())
                throw new Error('VERIFIED_ARTIFACT_ATTEMPT_FENCED');
        };
        check();
        const entries = (0, verified_artifact_batch_1.prepareVerifiedArtifactBatch)(batch, this.maxSizeBytes);
        const lock = batch.taskId + ':' + batch.attemptId;
        if (this.verifiedPublishing.has(lock))
            throw new Error('VERIFIED_ARTIFACT_PUBLICATION_BUSY');
        const local = !!this.baseDir && !!this.metadataFile && !this.storageAdapter;
        const remote = !this.baseDir && !!this.storageAdapter?.saveArtifactBatchSync && !!this.verifiedPayloadSink;
        if ((!local && !remote) || this.metadataPersistenceFailed)
            throw new Error('VERIFIED_ARTIFACT_DURABILITY_UNAVAILABLE');
        this.verifiedPublishing.add(lock);
        try {
            const metadata = entries.map(({ metadata }) => {
                if (local)
                    metadata.storedPath = (0, verified_artifact_batch_1.verifiedArtifactPath)(this.baseDir, metadata);
                return metadata;
            });
            const previous = metadata.map(item => this.getArtifactMetadata(item.id));
            const prefix = metadata[0].id.slice(0, -2);
            const existingBatch = this.getTaskArtifacts(batch.taskId).filter(item => item.id.startsWith(prefix));
            const replay = previous.some(Boolean) || existingBatch.length > 0;
            if (replay && existingBatch.length !== metadata.length)
                throw new Error('VERIFIED_ARTIFACT_PUBLICATION_CONFLICT');
            if (replay && !previous.every((item, i) => item && (0, verified_artifact_batch_1.sameVerifiedArtifact)(metadata[i], item)))
                throw new Error('VERIFIED_ARTIFACT_PUBLICATION_CONFLICT');
            if (replay && local) {
                for (const item of previous) {
                    (0, verified_artifact_batch_1.verifyExistingVerifiedArtifactFile)(this.baseDir, item);
                }
            }
            for (const entry of entries) {
                check();
                if (local)
                    (0, verified_artifact_batch_1.persistVerifiedArtifactFile)(this.baseDir, entry.metadata, entry.bytes);
                else
                    await this.verifiedPayloadSink(entry.metadata, entry.bytes);
                check();
            }
            if (!replay) {
                if (local) {
                    const snapshot = [...this.artifacts.values(), ...metadata];
                    try {
                        (0, verified_artifact_batch_1.persistArtifactSnapshot)(this.metadataFile, Buffer.from(JSON.stringify(snapshot, null, 2), 'utf-8'));
                    }
                    catch (error) {
                        this.metadataPersistenceFailed = true;
                        throw error;
                    }
                }
                else {
                    this.storageAdapter.saveArtifactBatchSync(metadata);
                }
                for (const item of metadata)
                    this.artifacts.set(item.id, item);
            }
            return metadata.map(item => ({ ...item }));
        }
        finally {
            this.verifiedPublishing.delete(lock);
        }
    }
    async publishVerifiedLargeArtifact(manifest, key, readPart, stillAuthorized) {
        const check = () => {
            if (!stillAuthorized())
                throw new Error('VERIFIED_ARTIFACT_ATTEMPT_FENCED');
        };
        check();
        const id = `art-large-${key}`;
        const lock = `${manifest.taskId}:${manifest.attemptId}`;
        if (this.verifiedPublishing.has(lock))
            throw new Error('VERIFIED_ARTIFACT_PUBLICATION_BUSY');
        const local = !!this.baseDir && !!this.metadataFile && !this.storageAdapter;
        const remote = !this.baseDir && !!this.storageAdapter?.saveArtifactBatchSync;
        if ((!local && !remote) || this.metadataPersistenceFailed) {
            throw new Error('VERIFIED_ARTIFACT_DURABILITY_UNAVAILABLE');
        }
        this.verifiedPublishing.add(lock);
        try {
            const metadata = {
                id,
                taskId: manifest.taskId,
                name: manifest.name,
                type: 'binary',
                mimeType: 'application/octet-stream',
                sizeBytes: manifest.sizeBytes,
                sha256: manifest.sha256,
                createdAt: Date.now()
            };
            if (local) {
                metadata.storedPath = (0, verified_artifact_batch_1.verifiedArtifactPath)(this.baseDir, metadata);
            }
            const existing = this.getArtifactMetadata(id);
            if (existing) {
                if (existing.taskId !== metadata.taskId || existing.name !== metadata.name ||
                    existing.sizeBytes !== metadata.sizeBytes || existing.sha256 !== metadata.sha256 ||
                    existing.type !== metadata.type || existing.mimeType !== metadata.mimeType ||
                    (local && existing.storedPath !== metadata.storedPath)) {
                    throw new Error('VERIFIED_ARTIFACT_PUBLICATION_CONFLICT');
                }
                if (local) {
                    try {
                        (0, verified_artifact_batch_1.verifyExistingVerifiedArtifactFile)(this.baseDir, existing);
                    }
                    catch {
                        throw new Error('LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
                    }
                }
                return { ...existing };
            }
            if (local) {
                fs.mkdirSync(path.dirname(metadata.storedPath), { recursive: true, mode: 0o700 });
                const tmp = `${metadata.storedPath}.${crypto.randomUUID()}.tmp`;
                const fd = fs.openSync(tmp, 'wx', 0o600);
                const hash = crypto.createHash('sha256');
                let written = 0;
                try {
                    for (let i = 0; i < manifest.partsSha.length; i++) {
                        check();
                        const part = await readPart(i);
                        check();
                        if (!(part instanceof Uint8Array) || crypto.createHash('sha256').update(part).digest('hex') !== manifest.partsSha[i]) {
                            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
                        }
                        hash.update(part);
                        fs.writeFileSync(fd, part);
                        written += part.byteLength;
                    }
                    if (written !== manifest.sizeBytes || hash.digest('hex') !== manifest.sha256) {
                        throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
                    }
                    fs.fsyncSync(fd);
                }
                catch (err) {
                    try {
                        fs.closeSync(fd);
                    }
                    catch { }
                    try {
                        fs.unlinkSync(tmp);
                    }
                    catch { }
                    throw err;
                }
                fs.closeSync(fd);
                fs.renameSync(tmp, metadata.storedPath);
                const snapshot = [...this.artifacts.values(), metadata];
                try {
                    (0, verified_artifact_batch_1.persistArtifactSnapshot)(this.metadataFile, Buffer.from(JSON.stringify(snapshot, null, 2), 'utf-8'));
                }
                catch (err) {
                    this.metadataPersistenceFailed = true;
                    throw err;
                }
            }
            else {
                this.storageAdapter.saveArtifactBatchSync([metadata]);
            }
            this.artifacts.set(metadata.id, metadata);
            return { ...metadata };
        }
        finally {
            this.verifiedPublishing.delete(lock);
        }
    }
    verifyLocalVerifiedArtifact(artifactId) {
        if (!this.baseDir || this.storageAdapter)
            return;
        const meta = this.getArtifactMetadata(artifactId);
        if (!meta || !meta.storedPath) {
            throw new Error('LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        }
        try {
            (0, verified_artifact_batch_1.verifyExistingVerifiedArtifactFile)(this.baseDir, meta);
        }
        catch {
            throw new Error('LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        }
    }
    saveArtifact(taskId, name, content, type = 'log', mimeType = 'text/plain') {
        const sanitizedName = path_sanitizer_1.PathSanitizer.sanitizeArtifactFilename(name);
        const buffer = Buffer.isBuffer(content)
            ? content
            : content instanceof ArrayBuffer
                ? Buffer.from(new Uint8Array(content))
                : content instanceof Uint8Array
                    ? Buffer.from(content)
                    : Buffer.from(content, 'utf-8');
        if (buffer.length > this.maxSizeBytes) {
            throw new Error(`ARTIFACT_SIZE_EXCEEDED: Artifact ${name} (${buffer.length} bytes) exceeds limit of ${this.maxSizeBytes} bytes`);
        }
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        const id = `art-${crypto.randomBytes(6).toString('hex')}`;
        const storedFileName = `${id}_${sanitizedName}`;
        let storedPath;
        if (this.baseDir) {
            const taskDir = path.join(this.baseDir, taskId);
            try {
                if (!fs.existsSync(taskDir)) {
                    fs.mkdirSync(taskDir, { recursive: true });
                }
                storedPath = path.join(taskDir, storedFileName);
                fs.writeFileSync(storedPath, buffer);
            }
            catch { }
        }
        let preview;
        if (type === 'log' || type === 'stdout' || type === 'stderr' || type === 'json' || type === 'csv') {
            const text = buffer.toString('utf-8');
            preview = text.length > 5000 ? text.substring(0, 5000) + '... [TRUNCATED]' : text;
        }
        const metadata = {
            id,
            taskId,
            name: sanitizedName,
            type,
            mimeType,
            sizeBytes: buffer.length,
            ...(storedPath ? { storedPath } : {}),
            sha256,
            preview,
            createdAt: Date.now()
        };
        this.artifacts.set(id, metadata);
        this.save();
        if (this.storageAdapter) {
            void this.storageAdapter.saveArtifactMetadata(metadata).catch(err => {
                console.error(`Failed to persist artifact metadata ${id}:`, err);
            });
        }
        if (this.payloadSink) {
            const bytes = Uint8Array.from(buffer);
            try {
                const pending = this.payloadSink(metadata, bytes);
                if (pending && typeof pending.catch === 'function') {
                    void pending.catch(err => console.error(`Failed to persist artifact payload ${id}:`, err));
                }
            }
            catch (err) {
                console.error(`Failed to persist artifact payload ${id}:`, err);
            }
        }
        return metadata;
    }
    getArtifactMetadata(artifact) {
        const artifactId = typeof artifact === 'string' ? artifact : artifact?.id;
        if (!artifactId)
            return undefined;
        const cached = this.artifacts.get(artifactId);
        if (cached)
            return cached;
        const durable = this.storageAdapter?.getArtifactMetadataSync?.(artifactId);
        if (durable)
            this.artifacts.set(durable.id, durable);
        return durable;
    }
    getTaskArtifacts(taskId) {
        if (!this.hydratedTaskIds.has(taskId) && this.storageAdapter?.listTaskArtifactsSync) {
            const durable = this.storageAdapter.listTaskArtifactsSync(taskId);
            for (const meta of durable)
                this.artifacts.set(meta.id, meta);
            this.hydratedTaskIds.add(taskId);
        }
        const list = [];
        for (const art of this.artifacts.values()) {
            if (art.taskId === taskId)
                list.push(art);
        }
        return list.sort((a, b) => a.createdAt - b.createdAt);
    }
    listArtifacts() {
        return Array.from(this.artifacts.values()).sort((a, b) => b.createdAt - a.createdAt);
    }
    readArtifactContent(artifactId) {
        const meta = this.artifacts.get(artifactId);
        if (!meta?.storedPath || !fs.existsSync(meta.storedPath)) {
            return undefined;
        }
        const bytes = fs.readFileSync(meta.storedPath);
        if (bytes.length !== meta.sizeBytes || crypto.createHash('sha256').update(bytes).digest('hex') !== meta.sha256) {
            throw new Error('ARTIFACT_PAYLOAD_INTEGRITY_FAILED');
        }
        return bytes;
    }
    // Compatibility alias retained for the legacy/local Express gateway. The
    // Cloudflare path reads payloads from R2 directly, while local file-backed
    // runtimes historically called getArtifactContent().
    getArtifactContent(artifactId) {
        return this.readArtifactContent(artifactId);
    }
}
exports.ArtifactStore = ArtifactStore;
