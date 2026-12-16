import { IStorageAdapter, TaskInventorySource, DeviceAdmissionState } from '../storage/storage-adapter.interface';
import { DurableTask, TaskStatus } from '../types/task';
import { ClientRecord, DeviceRecord } from '../types/auth';
import { ArtifactMetadata } from '../types/artifacts';
import { AuditEvent } from '../types/audit';
import { R2UsageRecord, IR2UsageStorage } from './r2-usage-guard';
import { KillSwitchState, IKillSwitchStorage } from '../security/kill-switch';

export interface SqlStorage {
  exec(query: string, ...params: any[]): { toArray(): any[]; one(): any; raw(): any };
}

export class CloudflareSqliteStorageAdapter implements IStorageAdapter, IR2UsageStorage, IKillSwitchStorage {
  constructor(private sql: SqlStorage) { this.initTables(); }

  private initTables() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        taskId TEXT PRIMARY KEY, taskKey TEXT, idempotencyKey TEXT, clientRequestId TEXT,
        backend TEXT NOT NULL, capability TEXT NOT NULL, requiredScope TEXT NOT NULL,
        status TEXT NOT NULL, priority INTEGER NOT NULL, payloadJson TEXT NOT NULL,
        retryPolicyJson TEXT NOT NULL, leaseJson TEXT, resultJson TEXT, errorJson TEXT,
        artifactsJson TEXT NOT NULL, logsJson TEXT NOT NULL, metadataJson TEXT,
        startedAt INTEGER, completedAt INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        attemptsJson TEXT NOT NULL DEFAULT '[]', activeAttemptId TEXT, externalRunJson TEXT, targetDeviceId TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_idemp ON tasks(idempotencyKey);
      CREATE INDEX IF NOT EXISTS idx_tasks_client_req ON tasks(clientRequestId);
      CREATE INDEX IF NOT EXISTS idx_tasks_priority_created ON tasks(priority DESC, createdAt DESC);

      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY, taskId TEXT NOT NULL, taskJson TEXT NOT NULL, expiresAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS clients (
        clientId TEXT PRIMARY KEY, name TEXT NOT NULL, scopesJson TEXT NOT NULL, status TEXT NOT NULL,
        createdAt INTEGER NOT NULL, tokenHash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        deviceId TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, status TEXT NOT NULL,
        capabilitiesJson TEXT NOT NULL, registeredAt INTEGER NOT NULL, lastConnectedAt INTEGER,
        lastHeartbeatAt INTEGER, revokedAt INTEGER, revocationReason TEXT, tokenHash TEXT NOT NULL, ip TEXT,
        activeTokenId TEXT
      );
      CREATE TABLE IF NOT EXISTS revoked_tokens (tokenId TEXT PRIMARY KEY, revokedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, taskId TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
        sizeBytes INTEGER NOT NULL, sha256 TEXT NOT NULL, mimeType TEXT, preview TEXT, createdAt INTEGER NOT NULL,
        r2CleanedAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(taskId);
      CREATE INDEX IF NOT EXISTS idx_artifacts_task_created ON artifacts(taskId, createdAt ASC);
      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, actor TEXT NOT NULL, actorType TEXT NOT NULL,
        action TEXT NOT NULL, resource TEXT, taskId TEXT, scopeUsed TEXT, result TEXT NOT NULL, detailsJson TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp DESC);
      CREATE TABLE IF NOT EXISTS oauth_clients (
        clientId TEXT PRIMARY KEY, clientSecret TEXT, clientName TEXT, redirectUrisJson TEXT NOT NULL,
        grantTypesJson TEXT NOT NULL, responseTypesJson TEXT NOT NULL, tokenAuthMethod TEXT NOT NULL,
        applicationType TEXT NOT NULL DEFAULT 'web', createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code TEXT PRIMARY KEY, clientId TEXT NOT NULL, redirectUri TEXT NOT NULL, codeChallenge TEXT,
        codeChallengeMethod TEXT, scope TEXT NOT NULL, state TEXT, resource TEXT, expiresAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS r2_usage_accounting (
        id TEXT PRIMARY KEY, monthKey TEXT NOT NULL, storedBytes INTEGER NOT NULL,
        objectCount INTEGER NOT NULL, classAOperations INTEGER NOT NULL,
        classBOperations INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_admission (
        deviceId TEXT PRIMARY KEY, closed INTEGER NOT NULL CHECK(closed IN (0, 1)), revision TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kill_switch_state (
        id TEXT PRIMARY KEY, stateJson TEXT NOT NULL, updatedAt INTEGER NOT NULL
      );
    `);

    // Existing Durable Object databases created by previous builds need additive migrations.
    // Ignore duplicate-column errors on fresh or already-migrated databases.
    try { this.sql.exec("ALTER TABLE oauth_clients ADD COLUMN applicationType TEXT NOT NULL DEFAULT 'web'"); } catch {}
    try { this.sql.exec('ALTER TABLE oauth_codes ADD COLUMN resource TEXT'); } catch {}
    try { this.sql.exec("ALTER TABLE tasks ADD COLUMN attemptsJson TEXT NOT NULL DEFAULT '[]'"); } catch {}
    try { this.sql.exec('ALTER TABLE tasks ADD COLUMN activeAttemptId TEXT'); } catch {}
    try { this.sql.exec('ALTER TABLE tasks ADD COLUMN externalRunJson TEXT'); } catch {}
    try { this.sql.exec('ALTER TABLE tasks ADD COLUMN targetDeviceId TEXT'); } catch {}
    try { this.sql.exec('ALTER TABLE devices ADD COLUMN activeTokenId TEXT'); } catch {}
    try { this.sql.exec('ALTER TABLE device_admission ADD COLUMN generation INTEGER NOT NULL DEFAULT 0'); } catch {}
    try { this.sql.exec('ALTER TABLE artifacts ADD COLUMN r2CleanedAt INTEGER'); } catch {}
  }

  private getFirstRow(query: string, ...params: any[]): any {
    const cursor: any = this.sql.exec(query, ...params);
    if (typeof cursor?.toArray === 'function') {
      const rows = cursor.toArray();
      return rows[0];
    }
    if (typeof cursor?.one === 'function') {
      try { return cursor.one(); } catch { return undefined; }
    }
    try { return Array.from(cursor)[0]; } catch { return undefined; }
  }

  getDeviceAdmissionSync(deviceId: string): DeviceAdmissionState | undefined {
    const row = this.sql.exec('SELECT deviceId, closed, revision, generation, updatedAt FROM device_admission WHERE deviceId = ?', deviceId).toArray()[0];
    if (!row) return undefined;
    if (row.closed !== 0 && row.closed !== 1) throw new Error('Invalid durable admission state');
    return {
      deviceId: row.deviceId,
      closed: row.closed === 1,
      revision: row.revision,
      generation: typeof row.generation === 'number' && Number.isSafeInteger(row.generation) && row.generation >= 0 ? row.generation : 0,
      updatedAt: row.updatedAt
    };
  }

  saveDeviceAdmissionSync(state: DeviceAdmissionState): void {
    this.sql.exec('INSERT OR REPLACE INTO device_admission (deviceId, closed, revision, generation, updatedAt) VALUES (?, ?, ?, ?, ?)',
      state.deviceId, state.closed ? 1 : 0, state.revision, state.generation ?? 0, state.updatedAt);
  }

  getTaskSync(taskId: string): DurableTask | undefined {
    const row = this.getFirstRow('SELECT * FROM tasks WHERE taskId = ?', taskId);
    return row ? this.rowToTask(row) : undefined;
  }

  async getTask(taskId: string): Promise<DurableTask | undefined> {
    return this.getTaskSync(taskId);
  }

  async saveTask(task: DurableTask): Promise<void> {
    this.saveTaskSync(task);
  }

  saveTaskSync(task: DurableTask): void {
    task.updatedAt = Date.now();
    this.sql.exec(
      `INSERT OR REPLACE INTO tasks (
        taskId, taskKey, idempotencyKey, clientRequestId, backend, capability, requiredScope, status, priority,
        payloadJson, retryPolicyJson, leaseJson, resultJson, errorJson, artifactsJson, logsJson, metadataJson,
        startedAt, completedAt, createdAt, updatedAt, attemptsJson, activeAttemptId, externalRunJson, targetDeviceId
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      task.taskId, task.taskKey || null, task.idempotencyKey || null, task.clientRequestId || null,
      task.backend, task.capability, task.requiredScope, task.status, task.priority,
      JSON.stringify(task.payload), JSON.stringify(task.retryPolicy), task.lease ? JSON.stringify(task.lease) : null,
      task.result !== undefined ? JSON.stringify(task.result) : null,
      task.error !== undefined ? JSON.stringify(task.error) : null,
      JSON.stringify(task.artifacts || []), JSON.stringify(task.logs || []),
      task.metadata ? JSON.stringify(task.metadata) : null, task.startedAt || null, task.completedAt || null,
      task.createdAt, task.updatedAt, JSON.stringify(task.attempts || []), task.activeAttemptId || null,
      task.externalRun ? JSON.stringify(task.externalRun) : null,
      task.targetDeviceId || null
    );
  }

  readTaskInventorySync(limit: number): TaskInventorySource[] {
    // Deliberately do not SELECT * or hydrate terminal history into TaskStore.
    const rows = this.sql.exec(
      "SELECT taskId, backend, capability, status, targetDeviceId, leaseJson, attemptsJson, createdAt, updatedAt, startedAt, completedAt FROM tasks WHERE status IN ('queued','claimed','acknowledged','running','retrying') OR (backend = 'local' AND status = 'stale') ORDER BY taskId LIMIT ?",
      limit
    ).toArray();
    return rows.map(row => ({
      taskId: row.taskId, backend: row.backend, capability: row.capability, status: row.status,
      targetDeviceId: row.targetDeviceId || undefined, lease: row.leaseJson ? JSON.parse(row.leaseJson) : undefined,
      attempts: row.attemptsJson ? JSON.parse(row.attemptsJson) : [],
      createdAt: row.createdAt, updatedAt: row.updatedAt, startedAt: row.startedAt || undefined,
      completedAt: row.completedAt || undefined
    }));
  }

  async listActiveTasks(): Promise<DurableTask[]> {
    const activeStatuses: TaskStatus[] = ['queued', 'claimed', 'acknowledged', 'running', 'retrying'];
    const placeholders = activeStatuses.map(() => '?').join(', ');
    return this.sql.exec(
      `SELECT * FROM tasks WHERE status IN (${placeholders})`,
      ...activeStatuses
    ).toArray().map(r => this.rowToTask(r));
  }

  async listTasks(filter?: { status?: TaskStatus; backend?: string; capability?: string; limit?: number; offset?: number }): Promise<DurableTask[]> {
    // The no-filter call is the Durable Object cold-start working-set hydration path.
    // Historical terminal rows are loaded lazily by primary key instead of on every eviction/restart.
    if (!filter) return this.listActiveTasks();

    let query = 'SELECT * FROM tasks WHERE 1=1';
    const params: any[] = [];
    if (filter.status) { query += ' AND status = ?'; params.push(filter.status); }
    if (filter.backend) { query += ' AND backend = ?'; params.push(filter.backend); }
    if (filter.capability) { query += ' AND capability = ?'; params.push(filter.capability); }
    query += ' ORDER BY priority DESC, createdAt DESC';
    if (filter.limit !== undefined) {
      query += ' LIMIT ?';
      params.push(filter.limit);
      if (filter.offset !== undefined) {
        query += ' OFFSET ?';
        params.push(filter.offset);
      }
    }
    return this.sql.exec(query, ...params).toArray().map(r => this.rowToTask(r));
  }

  async deleteTask(taskId: string): Promise<boolean> { this.sql.exec('DELETE FROM tasks WHERE taskId = ?', taskId); return true; }

  private rowToTask(row: any): DurableTask {
    let externalRun: any = undefined;
    if (row.externalRunJson) {
      try {
        externalRun = JSON.parse(row.externalRunJson);
      } catch (err) {
        console.error(`Failed to parse externalRunJson for task ${row.taskId}:`, err);
      }
    }

    return {
      taskId: row.taskId, taskKey: row.taskKey || undefined, idempotencyKey: row.idempotencyKey || undefined,
      clientRequestId: row.clientRequestId || undefined, backend: row.backend, capability: row.capability,
      requiredScope: row.requiredScope, status: row.status, priority: row.priority,
      payload: JSON.parse(row.payloadJson), retryPolicy: JSON.parse(row.retryPolicyJson),
      lease: row.leaseJson ? JSON.parse(row.leaseJson) : undefined,
      result: row.resultJson ? JSON.parse(row.resultJson) : undefined,
      error: row.errorJson ? JSON.parse(row.errorJson) : undefined,
      artifacts: JSON.parse(row.artifactsJson || '[]'), logs: JSON.parse(row.logsJson || '[]'),
      metadata: row.metadataJson ? JSON.parse(row.metadataJson) : undefined,
      attempts: JSON.parse(row.attemptsJson || '[]'), activeAttemptId: row.activeAttemptId || undefined,
      externalRun, targetDeviceId: row.targetDeviceId || undefined,
      startedAt: row.startedAt || undefined, completedAt: row.completedAt || undefined,
      createdAt: row.createdAt, updatedAt: row.updatedAt
    } as DurableTask;
  }

  async getIdempotency(key: string): Promise<DurableTask | undefined> {
    const row = this.getFirstRow('SELECT * FROM idempotency WHERE key = ? AND expiresAt > ?', key, Date.now());
    return row ? JSON.parse(row.taskJson) : undefined;
  }
  async setIdempotency(key: string, task: DurableTask, ttlMs = 24 * 3600 * 1000): Promise<void> {
    this.sql.exec('INSERT OR REPLACE INTO idempotency (key, taskId, taskJson, expiresAt) VALUES (?, ?, ?, ?)', key, task.taskId, JSON.stringify(task), Date.now() + ttlMs);
  }

  async getClient(clientId: string): Promise<ClientRecord | undefined> {
    const row = this.getFirstRow('SELECT * FROM clients WHERE clientId = ?', clientId);
    return row ? { clientId: row.clientId, name: row.name, scopes: JSON.parse(row.scopesJson), status: row.status, createdAt: row.createdAt, tokenHash: row.tokenHash } : undefined;
  }
  async saveClient(client: ClientRecord): Promise<void> {
    this.sql.exec('INSERT OR REPLACE INTO clients (clientId, name, scopesJson, status, createdAt, tokenHash) VALUES (?, ?, ?, ?, ?, ?)', client.clientId, client.name, JSON.stringify(client.scopes), client.status, client.createdAt, client.tokenHash);
  }
  async listClients(): Promise<ClientRecord[]> {
    return this.sql.exec('SELECT * FROM clients').toArray().map(r => ({ clientId: r.clientId, name: r.name, scopes: JSON.parse(r.scopesJson), status: r.status, createdAt: r.createdAt, tokenHash: r.tokenHash }));
  }

  async getDevice(deviceId: string): Promise<DeviceRecord | undefined> {
    const row = this.getFirstRow('SELECT * FROM devices WHERE deviceId = ?', deviceId);
    return row ? this.rowToDevice(row) : undefined;
  }
  async saveDevice(device: DeviceRecord): Promise<void> {
    this.sql.exec(`INSERT OR REPLACE INTO devices (deviceId, name, platform, status, capabilitiesJson, registeredAt, lastConnectedAt, lastHeartbeatAt, revokedAt, revocationReason, tokenHash, ip, activeTokenId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      device.deviceId, device.name, device.platform, device.status, JSON.stringify(device.capabilities), device.registeredAt,
      device.lastConnectedAt || null, device.lastHeartbeatAt || null, device.revokedAt || null, device.revocationReason || null, device.tokenHash, device.ip || null, device.activeTokenId || null);
  }
  async updateDeviceHeartbeat(deviceId: string, heartbeatAt: number): Promise<void> {
    this.sql.exec('UPDATE devices SET lastHeartbeatAt = MAX(COALESCE(lastHeartbeatAt, 0), ?) WHERE deviceId = ?', heartbeatAt, deviceId);
  }
  async updateDeviceStatus(deviceId: string, status: string, lastConnectedAt?: number): Promise<void> {
    if (lastConnectedAt) {
      this.sql.exec('UPDATE devices SET status = ?, lastConnectedAt = ? WHERE deviceId = ?', status, lastConnectedAt, deviceId);
    } else {
      this.sql.exec('UPDATE devices SET status = ? WHERE deviceId = ?', status, deviceId);
    }
  }
  async listDevices(): Promise<DeviceRecord[]> { return this.sql.exec('SELECT * FROM devices').toArray().map(r => this.rowToDevice(r)); }
  private rowToDevice(r: any): DeviceRecord {
    return { deviceId: r.deviceId, name: r.name, platform: r.platform, status: r.status, capabilities: JSON.parse(r.capabilitiesJson), registeredAt: r.registeredAt, lastConnectedAt: r.lastConnectedAt || undefined, lastHeartbeatAt: r.lastHeartbeatAt || undefined, revokedAt: r.revokedAt || undefined, revocationReason: r.revocationReason || undefined, tokenHash: r.tokenHash, ip: r.ip || undefined, activeTokenId: r.activeTokenId || undefined };
  }

  async isTokenRevoked(tokenId: string): Promise<boolean> { return !!this.getFirstRow('SELECT tokenId FROM revoked_tokens WHERE tokenId = ?', tokenId); }
  async revokeToken(tokenId: string): Promise<void> { this.sql.exec('INSERT OR REPLACE INTO revoked_tokens (tokenId, revokedAt) VALUES (?, ?)', tokenId, Date.now()); }

  async saveArtifactMetadata(meta: ArtifactMetadata): Promise<void> {
    this.sql.exec('INSERT OR REPLACE INTO artifacts (id, taskId, name, type, sizeBytes, sha256, mimeType, preview, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', meta.id, meta.taskId, meta.name, meta.type, meta.sizeBytes, meta.sha256, meta.mimeType || null, meta.preview || null, meta.createdAt);
  }
  saveArtifactBatchSync(metadata: ArtifactMetadata[]): void {
      if (!Array.isArray(metadata) || metadata.length < 1 || metadata.length > 32)
          throw new Error('VERIFIED_ARTIFACT_BATCH_DENIED');
      // One SQLite statement: a duplicate ID or constraint violation rolls
      // back every row. JSON input avoids the SQL parameter-count limit.
      this.sql.exec("INSERT INTO artifacts (id, taskId, name, type, sizeBytes, sha256, mimeType, preview, createdAt) SELECT json_extract(value, '$.id'), json_extract(value, '$.taskId'), json_extract(value, '$.name'), json_extract(value, '$.type'), json_extract(value, '$.sizeBytes'), json_extract(value, '$.sha256'), json_extract(value, '$.mimeType'), json_extract(value, '$.preview'), json_extract(value, '$.createdAt') FROM json_each(?)", JSON.stringify(metadata));
  }
  getArtifactMetadataSync(id: string): ArtifactMetadata | undefined {
    const row = this.getFirstRow('SELECT * FROM artifacts WHERE id = ?', id);
    return row ? this.rowToArtifact(row) : undefined;
  }
  async getArtifactMetadata(id: string): Promise<ArtifactMetadata | undefined> {
    return this.getArtifactMetadataSync(id);
  }
  listTaskArtifactsSync(taskId: string): ArtifactMetadata[] {
    return this.sql.exec('SELECT * FROM artifacts WHERE taskId = ? ORDER BY createdAt ASC', taskId).toArray().map(r => this.rowToArtifact(r));
  }
  async listTaskArtifacts(taskId: string): Promise<ArtifactMetadata[]> { return this.listTaskArtifactsSync(taskId); }
  async listArtifacts(): Promise<ArtifactMetadata[]> {
    // Gateway startup intentionally requests a lazy hydration snapshot here.
    // Full historical metadata remains authoritative in SQLite and is fetched by id/taskId on demand.
    return [];
  }
  hasExistingR2History(): boolean {
    const hasRow = (table: string): boolean =>
      this.sql.exec(`SELECT 1 AS present FROM ${table} LIMIT 1`).toArray().length > 0;
    if (hasRow('artifacts') || hasRow('tasks')) {
      return true;
    }
    const optionalRows = this.sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('large_v1_transfers', 'staged_artifact_transfers')"
    ).toArray();
    for (const row of optionalRows) {
      const name = typeof row?.name === 'string' ? row.name : '';
      if ((name === 'large_v1_transfers' || name === 'staged_artifact_transfers') && hasRow(name)) {
        return true;
      }
    }
    return false;
  }
  isArtifactR2CleanedSync(id: string): boolean {
    const row = this.getFirstRow('SELECT r2CleanedAt FROM artifacts WHERE id = ?', id);
    return !!row && row.r2CleanedAt !== undefined && row.r2CleanedAt !== null;
  }
  listPendingRetentionArtifacts(cutoffMs: number, limit = 200): ArtifactMetadata[] {
    const rows = this.sql.exec(
      "SELECT * FROM artifacts WHERE r2CleanedAt IS NULL AND createdAt <= ? AND (id LIKE 'art-large-%' OR id LIKE 'art-staged-%' OR sizeBytes >= 262144 OR type IN ('binary', 'image', 'archive', 'notebook')) ORDER BY createdAt ASC LIMIT ?",
      cutoffMs,
      limit
    ).toArray();
    return rows
      .filter((r: any) =>
        (r.r2CleanedAt === undefined || r.r2CleanedAt === null) &&
        typeof r.createdAt === 'number' && r.createdAt <= cutoffMs &&
        (String(r.id).startsWith('art-large-') || String(r.id).startsWith('art-staged-') ||
         Number(r.sizeBytes) >= 262144 || ['binary', 'image', 'archive', 'notebook'].includes(String(r.type)))
      )
      .slice(0, limit)
      .map((r: any) => this.rowToArtifact(r));
  }
  getEarliestPendingRetentionCreatedAt(): number | undefined {
    const row = this.getFirstRow(
      "SELECT MIN(createdAt) AS minCreated FROM artifacts WHERE r2CleanedAt IS NULL AND (id LIKE 'art-large-%' OR id LIKE 'art-staged-%' OR sizeBytes >= 262144 OR type IN ('binary', 'image', 'archive', 'notebook'))"
    );
    if (!row || typeof row.minCreated !== 'number' || !Number.isSafeInteger(row.minCreated) || row.minCreated <= 0) {
      return undefined;
    }
    return row.minCreated;
  }
  markArtifactR2Cleaned(id: string, cleanedAt = Date.now()): void {
    this.sql.exec('UPDATE artifacts SET r2CleanedAt = ? WHERE id = ? AND r2CleanedAt IS NULL', cleanedAt, id);
  }
  private rowToArtifact(row: any): ArtifactMetadata {
    return { id: row.id, taskId: row.taskId, name: row.name, type: row.type, sizeBytes: row.sizeBytes, sha256: row.sha256, mimeType: row.mimeType || undefined, preview: row.preview || undefined, createdAt: row.createdAt };
  }

  async appendAuditLog(event: AuditEvent): Promise<void> {
    this.sql.exec('INSERT OR REPLACE INTO audit_logs (id, timestamp, actor, actorType, action, resource, taskId, scopeUsed, result, detailsJson) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', event.id, event.timestamp, event.actor, event.actorType, event.action, event.resource || null, event.taskId || null, event.scopeUsed || null, event.result, event.details ? JSON.stringify(event.details) : null);
  }
  async getRecentAuditLogs(limit = 100): Promise<AuditEvent[]> {
    return this.sql.exec('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT ?', limit).toArray().map(r => ({ id: r.id, timestamp: r.timestamp, actor: r.actor, actorType: r.actorType, action: r.action, resource: r.resource || undefined, taskId: r.taskId || undefined, scopeUsed: r.scopeUsed || undefined, result: r.result, details: r.detailsJson ? JSON.parse(r.detailsJson) : undefined }));
  }
  listDurableUncertaintyEventsSync(): Array<{ timestamp: number; deviceId: string; action: string; details?: any }> {
    const rows = this.sql.exec(
      "SELECT id, timestamp, actor, action, detailsJson FROM audit_logs WHERE action IN ('DURABLE_AUTHORITY_ROLLBACK_FAILED', 'ADMIN_RECONCILE_DURABLE_UNCERTAINTY') ORDER BY timestamp ASC"
    ).toArray();
    const events: Array<{ timestamp: number; deviceId: string; action: string; details?: any }> = [];
    for (const r of rows) {
      if (Array.isArray(r)) {
        const action = String(r[4] || '');
        if (action !== 'DURABLE_AUTHORITY_ROLLBACK_FAILED' && action !== 'ADMIN_RECONCILE_DURABLE_UNCERTAINTY') continue;
        let details: any;
        if (typeof r[9] === 'string') { try { details = JSON.parse(r[9]); } catch {} }
        events.push({ timestamp: Number(r[1] || 0), deviceId: String(r[2] || ''), action, details });
      } else if (r && typeof r === 'object') {
        const action = String((r as any).action || '');
        if (action !== 'DURABLE_AUTHORITY_ROLLBACK_FAILED' && action !== 'ADMIN_RECONCILE_DURABLE_UNCERTAINTY') continue;
        let details: any;
        if (typeof (r as any).detailsJson === 'string') { try { details = JSON.parse((r as any).detailsJson); } catch {} }
        events.push({ timestamp: Number((r as any).timestamp || 0), deviceId: String((r as any).actor || ''), action, details });
      }
    }
    events.sort((a, b) => a.timestamp - b.timestamp);
    return events;
  }

  async saveOAuthClient(client: any): Promise<void> {
    this.sql.exec('INSERT OR REPLACE INTO oauth_clients (clientId, clientSecret, clientName, redirectUrisJson, grantTypesJson, responseTypesJson, tokenAuthMethod, applicationType, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', client.clientId, client.clientSecret || null, client.clientName, JSON.stringify(client.redirectUris || []), JSON.stringify(client.grantTypes || []), JSON.stringify(client.responseTypes || []), client.tokenAuthMethod || 'none', client.applicationType || 'web', client.createdAt || Date.now());
  }
  async getOAuthClient(clientId: string): Promise<any | undefined> {
    const row = this.getFirstRow('SELECT * FROM oauth_clients WHERE clientId = ?', clientId);
    return row ? { clientId: row.clientId, clientSecret: row.clientSecret || undefined, clientName: row.clientName, redirectUris: JSON.parse(row.redirectUrisJson), grantTypes: JSON.parse(row.grantTypesJson), responseTypes: JSON.parse(row.responseTypesJson), tokenAuthMethod: row.tokenAuthMethod, applicationType: row.applicationType || 'web', createdAt: row.createdAt } : undefined;
  }

  async saveOAuthCode(record: any): Promise<void> {
    this.sql.exec('INSERT OR REPLACE INTO oauth_codes (code, clientId, redirectUri, codeChallenge, codeChallengeMethod, scope, state, resource, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', record.code, record.clientId, record.redirectUri, record.codeChallenge || null, record.codeChallengeMethod || null, record.scope, record.state || null, record.resource || null, record.expiresAt);
  }
  async getOAuthCode(code: string): Promise<any | undefined> {
    const row = this.getFirstRow('SELECT * FROM oauth_codes WHERE code = ?', code);
    return row ? { code: row.code, clientId: row.clientId, redirectUri: row.redirectUri, codeChallenge: row.codeChallenge || undefined, codeChallengeMethod: row.codeChallengeMethod || undefined, scope: row.scope, state: row.state || undefined, resource: row.resource || undefined, expiresAt: row.expiresAt } : undefined;
  }
  async deleteOAuthCode(code: string): Promise<void> { this.sql.exec('DELETE FROM oauth_codes WHERE code = ?', code); }
  async getR2UsageAccounting(): Promise<R2UsageRecord | undefined> {
    const row = this.getFirstRow('SELECT * FROM r2_usage_accounting WHERE id = ?', 'singleton');
    if (!row) return undefined;
    return {
      monthKey: row.monthKey,
      storedBytes: Number(row.storedBytes || 0),
      objectCount: Number(row.objectCount || 0),
      classAOperations: Number(row.classAOperations || 0),
      classBOperations: Number(row.classBOperations || 0),
      updatedAt: Number(row.updatedAt || 0)
    };
  }

  async saveR2UsageAccounting(record: R2UsageRecord): Promise<void> {
    this.sql.exec(
      `INSERT OR REPLACE INTO r2_usage_accounting (
        id, monthKey, storedBytes, objectCount, classAOperations, classBOperations, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'singleton',
      record.monthKey,
      record.storedBytes,
      record.objectCount,
      record.classAOperations,
      record.classBOperations,
      record.updatedAt || Date.now()
    );
  }

  async getKillSwitchState(): Promise<KillSwitchState | undefined> {
    const row = this.getFirstRow('SELECT * FROM kill_switch_state WHERE id = ?', 'singleton');
    if (!row || !row.stateJson) return undefined;
    try {
      return JSON.parse(row.stateJson) as KillSwitchState;
    } catch {
      return undefined;
    }
  }

  async saveKillSwitchState(state: KillSwitchState): Promise<void> {
    this.sql.exec(
      `INSERT OR REPLACE INTO kill_switch_state (id, stateJson, updatedAt) VALUES (?, ?, ?)`,
      'singleton',
      JSON.stringify(state),
      Date.now()
    );
  }
}
