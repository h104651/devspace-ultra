import { createHash } from 'crypto';
import { LargeArtifactManifest, LargeArtifactLocalReceipt, normalizeLargeArtifactManifest,
    largeArtifactTransferKey, LARGE_ARTIFACT_PART_BYTES } from '../storage/large-artifact-manifest';

// One synchronous Durable Object SQL owner. No filesystem or whole-file buffer.
// Separate bounded candidate staging quota; no change to legacy chunk-store caps.
export interface LargeArtifactSql { exec(query: string, ...params: any[]): { toArray(): any[] } }
type Authority = (m: LargeArtifactManifest) => boolean;
const PART = LARGE_ARTIFACT_PART_BYTES, MAX = 20 * PART, PENDING = 40 * PART;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function check(value: unknown, code: string): asserts value { if (!value) throw new Error(code); }

export class SqliteLargeArtifactReceiver {
    constructor(private readonly sql: LargeArtifactSql, private readonly effectiveLimit: () => number) {
        sql.exec('CREATE TABLE IF NOT EXISTS large_v1_transfers (transferKey TEXT PRIMARY KEY, manifestJson TEXT NOT NULL, reservedBytes INTEGER NOT NULL CHECK(reservedBytes > 16777216 AND reservedBytes <= 20971520), verified INTEGER NOT NULL DEFAULT 0 CHECK(verified IN (0,1)))');
        sql.exec("CREATE TABLE IF NOT EXISTS large_v1_parts (transferKey TEXT NOT NULL, partIndex INTEGER NOT NULL CHECK(partIndex >= 0 AND partIndex < 20), payload BLOB NOT NULL CHECK(typeof(payload) = 'blob' AND length(payload) BETWEEN 1 AND 1048576), PRIMARY KEY (transferKey, partIndex))");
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
        // Conditional reservation is one atomic statement, including the quota check.
        this.sql.exec('INSERT INTO large_v1_transfers (transferKey, manifestJson, reservedBytes) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM large_v1_transfers) < 2 AND (SELECT COALESCE(SUM(reservedBytes),0) FROM large_v1_transfers) + ? <= ? ON CONFLICT(transferKey) DO NOTHING', key, encoded, m.sizeBytes, m.sizeBytes, PENDING);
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
        this.sql.exec('UPDATE large_v1_transfers SET verified = 1 WHERE transferKey = ?', key);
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
    // No automatic release: pending/verified bytes are retained until a durable
    // terminal receipt, reconciliation and cleanup policy are implemented.
}
