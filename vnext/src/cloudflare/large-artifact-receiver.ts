import { createHash } from 'crypto';
import { LargeArtifactManifest, LargeArtifactLocalReceipt, normalizeLargeArtifactManifest,
    largeArtifactTransferKey, LARGE_ARTIFACT_PART_BYTES, LARGE_ARTIFACT_PART_SLICE_BYTES } from '../storage/large-artifact-manifest';

// One synchronous Durable Object SQL owner. No filesystem or whole-file buffer.
// Separate bounded candidate staging quota; no change to legacy chunk-store caps.
export interface LargeArtifactSql { exec(query: string, ...params: any[]): { toArray(): any[] } }
type Authority = (m: LargeArtifactManifest) => boolean;
const PART = LARGE_ARTIFACT_PART_BYTES, SLICE = LARGE_ARTIFACT_PART_SLICE_BYTES, MAX = 20 * PART, PENDING = 40 * PART;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function check(value: unknown, code: string): asserts value { if (!value) throw new Error(code); }

export class SqliteLargeArtifactReceiver {
    constructor(private readonly sql: LargeArtifactSql, private readonly effectiveLimit: () => number) {
        sql.exec('CREATE TABLE IF NOT EXISTS large_v1_transfers (transferKey TEXT PRIMARY KEY, manifestJson TEXT NOT NULL, reservedBytes INTEGER NOT NULL CHECK(reservedBytes > 16777216 AND reservedBytes <= 20971520), verified INTEGER NOT NULL DEFAULT 0 CHECK(verified IN (0,1)), createdAt INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL DEFAULT 0)');
        sql.exec("CREATE TABLE IF NOT EXISTS large_v1_parts (transferKey TEXT NOT NULL, partIndex INTEGER NOT NULL CHECK(partIndex >= 0 AND partIndex < 20), payload BLOB NOT NULL CHECK(typeof(payload) = 'blob' AND length(payload) BETWEEN 1 AND 1048576), PRIMARY KEY (transferKey, partIndex))");
        sql.exec("CREATE TABLE IF NOT EXISTS large_v1_part_slices (transferKey TEXT NOT NULL, partIndex INTEGER NOT NULL CHECK(partIndex >= 0 AND partIndex < 20), sliceIndex INTEGER NOT NULL CHECK(sliceIndex >= 0 AND sliceIndex < 2), sliceCount INTEGER NOT NULL CHECK(sliceCount IN (1,2)), payload BLOB NOT NULL CHECK(typeof(payload) = 'blob' AND length(payload) BETWEEN 1 AND 524288), PRIMARY KEY (transferKey, partIndex, sliceIndex))");
        try { sql.exec('ALTER TABLE large_v1_transfers ADD COLUMN createdAt INTEGER NOT NULL DEFAULT 0'); } catch {}
        try { sql.exec('ALTER TABLE large_v1_transfers ADD COLUMN updatedAt INTEGER NOT NULL DEFAULT 0'); } catch {}
    }
    private limit(m: LargeArtifactManifest) {
        const max = this.effectiveLimit();
        check(Number.isSafeInteger(max) && m.sizeBytes <= Math.min(MAX, max), 'LARGE_R2_LOGICAL_LIMIT');
    }
    private load(key: string) {
        check(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key), 'LARGE_SQL_KEY_DENIED');
        const row = this.sql.exec('SELECT manifestJson, reservedBytes, verified FROM large_v1_transfers WHERE transferKey = ?', key).toArray()[0];
        check(row && typeof row.manifestJson === 'string' && Buffer.byteLength(row.manifestJson) <= 65536, 'LARGE_SQL_RESERVATION_DENIED');
        const m = normalizeLargeArtifactManifest(JSON.parse(row.manifestJson));
        check(largeArtifactTransferKey(m) === key && m.sizeBytes === row.reservedBytes && (row.verified === 0 || row.verified === 1), 'LARGE_SQL_RESERVATION_DENIED');
        this.limit(m);
        return { m, verified: row.verified === 1 };
    }
    private authority(m: LargeArtifactManifest, allowed: Authority) {
        check(allowed(m) === true, 'LARGE_ARTIFACT_ATTEMPT_FENCED');
    }
    private size(m: LargeArtifactManifest, index: number) {
        check(Number.isInteger(index) && index >= 0 && index < m.partsSha.length, 'LARGE_SQL_PART_DENIED');
        return Math.min(PART, m.sizeBytes - index * PART);
    }
    private read(key: string, m: LargeArtifactManifest, index: number): Uint8Array | undefined {
        const length = this.size(m, index);
        const row = this.sql.exec('SELECT payload FROM large_v1_parts WHERE transferKey = ? AND partIndex = ?', key, index).toArray()[0];
        if (!row) return undefined;
        const payload = row.payload;
        check(payload instanceof ArrayBuffer || payload instanceof Uint8Array, 'LARGE_SQL_PART_INTEGRITY');
        const bytes = new Uint8Array(payload instanceof ArrayBuffer ? payload : payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer);
        check(bytes.byteLength === length && digest(bytes) === m.partsSha[index], 'LARGE_SQL_PART_INTEGRITY');
        return bytes;
    }
    async begin(input: LargeArtifactManifest, allowed: Authority): Promise<string> {
        const m = normalizeLargeArtifactManifest(input), key = largeArtifactTransferKey(m), encoded = JSON.stringify(m);
        this.limit(m); this.authority(m, allowed);
        const now = Date.now();
        // Conditional reservation is one atomic statement, including the quota check.
        this.sql.exec('INSERT INTO large_v1_transfers (transferKey, manifestJson, reservedBytes, createdAt, updatedAt) SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM large_v1_transfers) < 2 AND (SELECT COALESCE(SUM(reservedBytes),0) FROM large_v1_transfers) + ? <= ? ON CONFLICT(transferKey) DO NOTHING', key, encoded, m.sizeBytes, now, now, m.sizeBytes, PENDING);
        check(this.sql.exec('SELECT transferKey FROM large_v1_transfers WHERE transferKey = ?', key).toArray().length === 1, 'LARGE_SQL_QUOTA');
        check(JSON.stringify(this.load(key).m) === encoded, 'LARGE_SQL_CONFLICT');
        this.authority(m, allowed);
        return key;
    }
    async put(key: string, index: number, bytes: Uint8Array, allowed: Authority): Promise<void> {
        const { m, verified } = this.load(key); this.authority(m, allowed);
        check(bytes instanceof Uint8Array && bytes.byteLength === this.size(m, index), 'LARGE_SQL_PART_DENIED');
        const copy = new Uint8Array(bytes);
        check(digest(copy) === m.partsSha[index], 'LARGE_SQL_PART_DENIED');
        const previous = this.read(key, m, index);
        if (previous) {
            check(Buffer.from(previous).equals(Buffer.from(copy)), 'LARGE_SQL_CONFLICT');
            this.authority(m, allowed); return;
        }
        check(!verified, 'LARGE_SQL_VERIFIED_PART_MISSING');
        this.authority(m, allowed);
        this.sql.exec('INSERT INTO large_v1_parts (transferKey, partIndex, payload) VALUES (?, ?, ?)', key, index, copy.buffer);
        this.sql.exec('UPDATE large_v1_transfers SET updatedAt = ? WHERE transferKey = ?', Date.now(), key);
        const readback = this.read(key, m, index);
        check(readback && Buffer.from(readback).equals(Buffer.from(copy)), 'LARGE_SQL_PART_INTEGRITY');
        this.authority(m, allowed);
    }
    async missing(key: string, allowed: Authority): Promise<number[]> {
        const { m, verified } = this.load(key), missing: number[] = [];
        this.authority(m, allowed);
        for (let i = 0; i < m.partsSha.length; i++) {
            this.authority(m, allowed);
            if (!this.read(key, m, i)) missing.push(i);
        }
        check(!verified || missing.length === 0, 'LARGE_SQL_VERIFIED_PART_MISSING');
        return missing;
    }
    async finish(key: string, allowed: Authority): Promise<LargeArtifactLocalReceipt> {
        const { m } = this.load(key), hash = createHash('sha256');
        this.authority(m, allowed);
        for (let i = 0; i < m.partsSha.length; i++) {
            this.authority(m, allowed);
            const bytes = this.read(key, m, i);
            check(bytes, 'LARGE_SQL_INCOMPLETE'); hash.update(bytes);
        }
        check(hash.digest('hex') === m.sha256, 'LARGE_SQL_PAYLOAD_INTEGRITY');
        this.authority(m, allowed);
        this.sql.exec('UPDATE large_v1_transfers SET verified = 1, updatedAt = ? WHERE transferKey = ?', Date.now(), key);
        check(this.load(key).verified, 'LARGE_SQL_VERIFICATION_UNCONFIRMED');
        this.authority(m, allowed);
        return { key, sizeBytes: m.sizeBytes, sha256: m.sha256, status: 'verified-local-only' };
    }
    async readVerifiedPart(key: string, index: number, allowed: Authority): Promise<Uint8Array> {
        const { m, verified } = this.load(key); this.authority(m, allowed);
        check(verified, 'LARGE_SQL_NOT_VERIFIED');
        const bytes = this.read(key, m, index);
        check(bytes, 'LARGE_SQL_VERIFIED_PART_MISSING');
        this.authority(m, allowed); return bytes;
    }
    async putSlice(key: string, partIndex: number, sliceIndex: number, sliceCount: number, bytes: Uint8Array, allowed: Authority): Promise<void> {
        const { m, verified } = this.load(key); this.authority(m, allowed);
        const partLen = this.size(m, partIndex);
        const expectedSlices = partLen > SLICE ? 2 : 1;
        check(sliceCount === expectedSlices && Number.isInteger(sliceIndex) && sliceIndex >= 0 && sliceIndex < sliceCount, 'LARGE_SQL_PART_DENIED');
        const expectedLen = sliceCount === 1 ? partLen : (sliceIndex === 0 ? SLICE : partLen - SLICE);
        check(bytes instanceof Uint8Array && bytes.byteLength === expectedLen, 'LARGE_SQL_PART_DENIED');
        const copy = new Uint8Array(bytes);
        if (sliceCount === 1) {
            await this.put(key, partIndex, copy, allowed);
            return;
        }
        const existingPart = this.read(key, m, partIndex);
        if (existingPart) {
            const offset = sliceIndex * SLICE;
            check(Buffer.from(existingPart.subarray(offset, offset + expectedLen)).equals(Buffer.from(copy)), 'LARGE_SQL_CONFLICT');
            this.authority(m, allowed);
            return;
        }
        check(!verified, 'LARGE_SQL_VERIFIED_PART_MISSING');
        const existingSliceRow = this.sql.exec('SELECT sliceCount, payload FROM large_v1_part_slices WHERE transferKey = ? AND partIndex = ? AND sliceIndex = ?', key, partIndex, sliceIndex).toArray()[0];
        if (existingSliceRow) {
            const p = existingSliceRow.payload;
            const existingBytes = new Uint8Array(p instanceof ArrayBuffer ? p : p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength) as ArrayBuffer);
            check(existingSliceRow.sliceCount === sliceCount && Buffer.from(existingBytes).equals(Buffer.from(copy)), 'LARGE_SQL_CONFLICT');
        } else {
            this.sql.exec('INSERT INTO large_v1_part_slices (transferKey, partIndex, sliceIndex, sliceCount, payload) VALUES (?, ?, ?, ?, ?)', key, partIndex, sliceIndex, sliceCount, copy.buffer);
        }
        this.sql.exec('UPDATE large_v1_transfers SET updatedAt = ? WHERE transferKey = ?', Date.now(), key);
        const rows = this.sql.exec('SELECT sliceIndex, payload FROM large_v1_part_slices WHERE transferKey = ? AND partIndex = ? ORDER BY sliceIndex ASC', key, partIndex).toArray();
        if (rows.length === sliceCount) {
            const chunks = rows.map(row => {
                check(row.payload instanceof ArrayBuffer || row.payload instanceof Uint8Array, 'LARGE_SQL_PART_INTEGRITY');
                return new Uint8Array(row.payload instanceof ArrayBuffer ? row.payload : row.payload.buffer.slice(row.payload.byteOffset, row.payload.byteOffset + row.payload.byteLength) as ArrayBuffer);
            });
            const combined = new Uint8Array(partLen);
            combined.set(chunks[0], 0);
            combined.set(chunks[1], SLICE);
            await this.put(key, partIndex, combined, allowed);
            this.sql.exec('DELETE FROM large_v1_part_slices WHERE transferKey = ? AND partIndex = ?', key, partIndex);
        }
        this.authority(m, allowed);
    }
    has(key: string): boolean {
        if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) return false;
        return this.sql.exec('SELECT transferKey FROM large_v1_transfers WHERE transferKey = ?', key).toArray().length === 1;
    }
    manifest(key: string): LargeArtifactManifest {
        return this.load(key).m;
    }
    release(key: string): void {
        check(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key), 'LARGE_SQL_KEY_DENIED');
        this.sql.exec('DELETE FROM large_v1_part_slices WHERE transferKey = ?', key);
        this.sql.exec('DELETE FROM large_v1_parts WHERE transferKey = ?', key);
        this.sql.exec('DELETE FROM large_v1_transfers WHERE transferKey = ?', key);
    }
    getEarliestTransferTimestamp(): number | undefined {
        const row = this.sql.exec('SELECT MIN(CASE WHEN updatedAt > createdAt THEN updatedAt ELSE createdAt END) AS minTs FROM large_v1_transfers WHERE createdAt > 0 OR updatedAt > 0').toArray()[0];
        if (!row || typeof row.minTs !== 'number' || !Number.isSafeInteger(row.minTs) || row.minTs <= 0) {
            return undefined;
        }
        return row.minTs;
    }
    reconcileExpired(cutoffMs: number, shouldRetain: (manifest: LargeArtifactManifest) => boolean): number {
        const rows = this.sql.exec('SELECT transferKey, manifestJson, createdAt, updatedAt FROM large_v1_transfers').toArray();
        let removed = 0;
        for (const row of rows) {
            const ts = Math.max(Number(row.updatedAt) || 0, Number(row.createdAt) || 0);
            if (ts <= 0 || ts >= cutoffMs) continue;
            let retain = true;
            try {
                const m = normalizeLargeArtifactManifest(JSON.parse(row.manifestJson));
                retain = shouldRetain(m);
            } catch {
                retain = false;
            }
            if (!retain) {
                this.release(row.transferKey);
                removed++;
            }
        }
        return removed;
    }
}
