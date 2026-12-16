import * as assert from 'assert';
import * as crypto from 'crypto';
import { WebSocketServer } from 'ws';
import { GatewayDurableObject } from '../../src/cloudflare/gateway-durable-object';
import { SqlStorage } from '../../src/cloudflare/sqlite-storage-adapter';
import { AuthManager } from '../../src/security/auth-manager';
import { KillSwitch } from '../../src/security/kill-switch';
import { TaskStore } from '../../src/storage/task-store';
import { LocalAgentClient } from '../../src/local-agent/client';
import {
  HEARTBEAT_TTL_MS,
  MAX_PENDING_AGENT_SOCKETS,
  PENDING_REGISTRATION_TTL_MS
} from '../../src/gateway/connection-health-policy';

function createBarrier() {
  let resolve!: () => void;
  let reject!: (err: any) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function hasAuthorityKey(k: any): boolean {
  return k === 'agent-session-authority-v1' || (!!k && typeof k === 'object' && 'agent-session-authority-v1' in k);
}

class LifecycleMockSqlStorage implements SqlStorage {
  public tables: Map<string, Map<string, any>> = new Map();

  private mapTask(row: any[]) {
    return {
      taskId: row[0], taskKey: row[1], idempotencyKey: row[2], clientRequestId: row[3],
      backend: row[4], capability: row[5], requiredScope: row[6], status: row[7],
      priority: row[8], payloadJson: row[9], retryPolicyJson: row[10], leaseJson: row[11],
      resultJson: row[12], errorJson: row[13], artifactsJson: row[14], logsJson: row[15],
      metadataJson: row[16], startedAt: row[17], completedAt: row[18], createdAt: row[19], updatedAt: row[20],
      attemptsJson: row[21], activeAttemptId: row[22], externalRunJson: row[23], targetDeviceId: row[24]
    };
  }

  private mapArtifact(row: any[]) {
    return {
      id: row[0], taskId: row[1], name: row[2], type: row[3], sizeBytes: row[4],
      sha256: row[5], mimeType: row[6], preview: row[7], createdAt: row[8],
      r2CleanedAt: row[9]
    };
  }

  exec(query: string, ...params: any[]): { toArray(): any[]; one(): any; raw(): any } {
    const q = query.trim().toUpperCase();
    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX') || q.startsWith('ALTER TABLE')) {
      const m = query.match(/CREATE TABLE IF NOT EXISTS\s+([a-zA-Z0-9_]+)/i);
      if (m && !this.tables.has(m[1])) this.tables.set(m[1], new Map());
      return { toArray: () => [], one: () => null, raw: () => [] };
    }
    if (q.startsWith('INSERT') || q.startsWith('INSERT OR REPLACE')) {
      const m = query.match(/INTO\s+([a-zA-Z0-9_]+)/i);
      if (m) {
        if (!this.tables.has(m[1])) this.tables.set(m[1], new Map());
        this.tables.get(m[1])!.set(String(params[0]), params);
      }
      return { toArray: () => [], one: () => null, raw: () => [] };
    }
    if (q.startsWith('DELETE')) {
      const m = query.match(/FROM\s+([a-zA-Z0-9_]+)/i);
      if (m) this.tables.get(m[1])?.delete(String(params[0]));
      return { toArray: () => [], one: () => null, raw: () => [] };
    }
    if (q.startsWith('UPDATE')) {
      const m = query.match(/UPDATE\s+([a-zA-Z0-9_]+)/i);
      if (m && m[1] === 'devices') {
        const table = this.tables.get('devices');
        if (table) {
          if (query.includes('lastHeartbeatAt')) {
            const [hb, devId] = params;
            const row = table.get(String(devId));
            if (row) row[7] = Math.max(Number(row[7]) || 0, Number(hb));
          } else if (query.includes('lastConnectedAt')) {
            const [status, connAt, devId] = params;
            const row = table.get(String(devId));
            if (row) { row[3] = status; row[6] = connAt; }
          } else if (query.includes('status')) {
            const [status, devId] = params;
            const row = table.get(String(devId));
            if (row) row[3] = status;
          }
        }
      }
      return { toArray: () => [], one: () => null, raw: () => [] };
    }
    if (q.startsWith('SELECT')) {
      const m = query.match(/FROM\s+([a-zA-Z0-9_]+)/i);
      if (!m) return { toArray: () => [], one: () => null, raw: () => [] };
      const tableName = m[1];
      const table = this.tables.get(tableName) || new Map();
      const rows = Array.from(table.values());
      if (tableName === 'devices') {
        const mapped = rows.map(r => ({
          deviceId: r[0], name: r[1], platform: r[2], status: r[3],
          capabilitiesJson: r[4], registeredAt: r[5], lastConnectedAt: r[6],
          lastHeartbeatAt: r[7], revokedAt: r[8], revocationReason: r[9],
          tokenHash: r[10], ip: r[11], activeTokenId: r[12]
        }));
        if (/WHERE\s+DEVICEID\s*=\s*\?/i.test(query)) {
          const filtered = mapped.filter(d => d.deviceId === String(params[0]));
          return { toArray: () => filtered, one: () => filtered[0] || null, raw: () => filtered[0] || null };
        }
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
      }
      if (tableName === 'tasks') {
        let mapped = rows.map(r => this.mapTask(r));
        if (/WHERE\s+TASKID\s*=\s*\?/i.test(query)) mapped = mapped.filter(t => t.taskId === String(params[0]));
        else if (/WHERE\s+BACKEND\s*=\s*\?/i.test(query)) mapped = mapped.filter(t => t.backend === String(params[0]));
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
      }
      if (tableName === 'artifacts') {
        if (/SELECT\s+MIN\(createdAt\)\s+AS\s+minCreated/i.test(query)) {
          const pending = rows.filter(r => r[9] === undefined || r[9] === null);
          const minCreated = pending.length > 0 ? Math.min(...pending.map(r => Number(r[8]))) : null;
          return { toArray: () => [{ minCreated }], one: () => ({ minCreated }), raw: () => [{ minCreated }] };
        }
        const mapped = rows.map(r => this.mapArtifact(r));
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
      }
      if (tableName === 'r2_usage_accounting') {
        const row = table.get(String(params[0])) || rows[0];
        const mapped = row ? [{ id: row[0], monthKey: row[1], storedBytes: row[2], objectCount: row[3], classAOperations: row[4], classBOperations: row[5], updatedAt: row[6] }] : [];
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
      }
      if (tableName === 'kill_switch_state') {
        const row = table.get(String(params[0])) || rows[0];
        const mapped = row ? [{ id: row[0], stateJson: row[1], updatedAt: row[2] }] : [];
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
      }
      if (tableName === 'sqlite_master') {
        return { toArray: () => [], one: () => null, raw: () => [] };
      }
      if (tableName === 'revoked_tokens' && /WHERE\s+TOKENID\s*=\s*\?/i.test(query)) {
        const filtered = rows.filter(r => r[0] === String(params[0])).map(r => ({ tokenId: r[0], revokedAt: r[1] }));
        return { toArray: () => filtered, one: () => filtered[0] || null, raw: () => filtered[0] || null };
      }
      if (tableName === 'audit_logs') {
        const mapped = rows.map(r => ({
          id: r[0], timestamp: r[1], actor: r[2], actorType: r[3], action: r[4],
          resource: r[5], taskId: r[6], scopeUsed: r[7], result: r[8], detailsJson: r[9]
        }));
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
      }
      return { toArray: () => rows, one: () => rows[0] || null, raw: () => rows[0] || null };
    }
    return { toArray: () => [], one: () => null, raw: () => [] };
  }
}

class LifecycleMockWebSocket {
  private attachment: any = null;
  public sentMessages: any[] = [];
  public closed = false;
  public closeCode?: number;
  public closeReason?: string;
  public readyState = 1;

  serializeAttachment(att: any) { this.attachment = structuredClone(att); }
  deserializeAttachment() { return this.attachment ? structuredClone(this.attachment) : null; }
  send(data: string) { this.sentMessages.push(JSON.parse(data)); }
  close(code?: number, reason?: string) {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
  }
}

function createLifecycleDO(opts?: { withR2?: boolean }) {
  const sql = new LifecycleMockSqlStorage();
  const kv = new Map<string, any>();
  const webSockets: LifecycleMockWebSocket[] = [];
  let putHook: ((keyOrEntries: any, value?: any, origPut?: any) => Promise<void>) | undefined;

  const origPut = async (keyOrEntries: any, value?: any) => {
    if (typeof keyOrEntries === 'string') {
      kv.set(keyOrEntries, structuredClone(value));
    } else if (keyOrEntries && typeof keyOrEntries === 'object') {
      for (const [k, v] of Object.entries(keyOrEntries)) {
        kv.set(k, structuredClone(v));
      }
    }
  };

  const ctx = {
    storage: {
      sql,
      get: async (key: string) => kv.has(key) ? structuredClone(kv.get(key)) : undefined,
      put: async (keyOrEntries: any, value?: any) => {
        if (putHook) return putHook(keyOrEntries, value, origPut);
        return origPut(keyOrEntries, value);
      },
      setAlarm: async (when: number) => { kv.set('alarm', when); },
      deleteAlarm: async () => { kv.delete('alarm'); }
    },
    getWebSockets: () => webSockets.filter(ws => !ws.closed),
    acceptWebSocket: (ws: LifecycleMockWebSocket) => {
      if (!webSockets.includes(ws)) webSockets.push(ws);
    },
    blockConcurrencyWhile: async (fn: () => Promise<void>) => { await fn(); }
  };

  const env: any = {
    MASTER_SECRET: 'issue29-watchdog-master-secret-32chars!',
    ADMIN_SECRET: 'issue29-watchdog-admin-secret-32chars!!'
  };
  if (opts?.withR2) {
    const objects = new Map<string, Uint8Array>();
    env.ARTIFACTS_R2 = {
      put: async (k: string, v: any) => { objects.set(k, v instanceof Uint8Array ? v : new Uint8Array()); return { key: k, size: 10 }; },
      get: async () => null,
      head: async (k: string) => objects.has(k) ? { key: k, size: 10 } : null,
      delete: async (k: string) => { objects.delete(k); }
    };
  }

  const gateway = new GatewayDurableObject(ctx, env);
  return {
    gateway, sql, kv, webSockets, ctx, env,
    setPutHook: (fn?: typeof putHook) => { putHook = fn; }
  };
}

async function acceptWsViaFetch(gateway: GatewayDurableObject): Promise<{ status: number; ws?: LifecycleMockWebSocket }> {
  const OrigResponse = globalThis.Response;
  const OrigPair = (globalThis as any).WebSocketPair;
  let serverWs: LifecycleMockWebSocket | undefined;
  (globalThis as any).WebSocketPair = class {
    0: LifecycleMockWebSocket;
    1: LifecycleMockWebSocket;
    constructor() {
      this[0] = new LifecycleMockWebSocket();
      this[1] = new LifecycleMockWebSocket();
      serverWs = this[1];
    }
  };
  (globalThis as any).Response = class extends OrigResponse {
    constructor(body?: any, init?: any) {
      if (init?.status === 101) {
        return { status: 101, webSocket: init.webSocket } as any;
      }
      super(body, init);
    }
  };
  try {
    const res = await gateway.fetch(new Request('https://gw.test/ws/agent', { headers: { Upgrade: 'websocket' } }));
    return { status: res.status, ws: res.status === 101 ? serverWs : undefined };
  } finally {
    globalThis.Response = OrigResponse;
    (globalThis as any).WebSocketPair = OrigPair;
  }
}

export async function runIssue29WatchdogLifecycleTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      passed++;
    } catch (err) {
      console.error(`Issue29 Watchdog Lifecycle Test FAILED (${name}):`, err);
      failed++;
    }
  }

  // F1-1: Pending socket after acceptWebSocket & before AGENT_REGISTER is protected until deadline, then evicted
  await test('F1-1: Pending registration survives early watchdog, expires cleanly after deadline, and survives hibernation', async () => {
    const { gateway, kv, ctx, env } = createLifecycleDO();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager as AuthManager;
    const { deviceId: d0, token: t0 } = auth.registerDevice('ActiveDev', 'windows', ['local:read_file']);
    const acc0 = await acceptWsViaFetch(gateway);
    assert.strictEqual(acc0.status, 101);
    await gateway.webSocketMessage(acc0.ws as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId: d0, token: t0, capabilities: ['local:read_file'] }));

    const acc1 = await acceptWsViaFetch(gateway);
    assert.strictEqual(acc1.status, 101);
    const pendingWs = acc1.ws!;
    const pendingAtt = pendingWs.deserializeAttachment();
    assert.strictEqual(pendingAtt.pendingRegistration, true);
    assert.ok(pendingAtt.registrationDeadlineAt >= pendingAtt.acceptedAt + PENDING_REGISTRATION_TTL_MS);

    // Watchdog fires 1ms later -> pending socket must NOT be closed prematurely
    (gateway as any).watchdogDueAt = Date.now() - 1;
    await gateway.alarm();
    assert.strictEqual(pendingWs.closed, false);

    // Simulate DO hibernation wake: pending attachment persists across new DO instance
    const wokenDO = new GatewayDurableObject(ctx, env);
    await (wokenDO as any).ready;
    assert.strictEqual((wokenDO as any).sessionAuthority.size, 1);

    // Pending socket cannot execute tasks, heartbeat, or extend sessions
    const fakeTaskStore = (wokenDO as any).taskStore as TaskStore;
    fakeTaskStore.createTask({ backend: 'local', capability: 'local:read_file', targetDeviceId: d0, payload: { path: 'x' } });
    await wokenDO.webSocketMessage(pendingWs as any, JSON.stringify({ type: 'TASK_CLAIM_POLL', deviceId: d0, supportedCapabilities: ['local:read_file'] }));
    assert.strictEqual(pendingWs.closed, true);
    assert.strictEqual(pendingWs.closeCode, 1008);
    assert.ok(pendingWs.sentMessages.some(m => m.error?.includes('AUTH_REQUIRED')));
    assert.strictEqual((wokenDO as any).getActiveSession(d0)?.socket, acc0.ws);
  });

  // F1-2: Idle pending socket arms alarm and is closed on Registration timeout; bounded pending socket cap
  await test('F1-2: Idle pending socket cannot stay indefinitely and respects MAX_PENDING_AGENT_SOCKETS', async () => {
    const { gateway, kv } = createLifecycleDO();
    await (gateway as any).ready;
    const acc = await acceptWsViaFetch(gateway);
    assert.strictEqual(acc.status, 101);
    const pendingWs = acc.ws!;
    const armedAlarm = kv.get('alarm');
    assert.ok(typeof armedAlarm === 'number' && armedAlarm <= Date.now() + PENDING_REGISTRATION_TTL_MS + 1000);

    // Advance past registrationDeadlineAt and run watchdog via alarm()
    const att = pendingWs.deserializeAttachment();
    att.registrationDeadlineAt = Date.now() - 1;
    pendingWs.serializeAttachment(att);
    await gateway.alarm();
    assert.strictEqual(pendingWs.closed, true);
    assert.strictEqual(pendingWs.closeCode, 1008);
    assert.strictEqual(pendingWs.closeReason, 'Registration timeout');
    assert.strictEqual(kv.get('alarm'), undefined);

    // Expired AGENT_REGISTER arriving before alarm is also rejected
    const accLate = await acceptWsViaFetch(gateway);
    const lateWs = accLate.ws!;
    const lateAtt = lateWs.deserializeAttachment();
    lateAtt.registrationDeadlineAt = Date.now() - 1;
    lateWs.serializeAttachment(lateAtt);
    const { deviceId, token } = (gateway as any).authManager.registerDevice('LateDev', 'windows', ['local:read_file']);
    await gateway.webSocketMessage(lateWs as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
    assert.strictEqual(lateWs.closed, true);
    assert.strictEqual(lateWs.closeReason, 'Registration timeout');
    assert.strictEqual((gateway as any).sessionAuthority.has(deviceId), false);

    // Resource limit: MAX_PENDING_AGENT_SOCKETS cap rejects excess upgrades with 429
    const pendingSockets: LifecycleMockWebSocket[] = [];
    for (let i = 0; i < MAX_PENDING_AGENT_SOCKETS; i++) {
      const res = await acceptWsViaFetch(gateway);
      assert.strictEqual(res.status, 101);
      pendingSockets.push(res.ws!);
    }
    const overflow = await acceptWsViaFetch(gateway);
    assert.strictEqual(overflow.status, 429);

    // An expired pending socket is evicted opportunistically to free room for a legitimate upgrade
    const expAtt = pendingSockets[0].deserializeAttachment();
    expAtt.registrationDeadlineAt = Date.now() - 1;
    pendingSockets[0].serializeAttachment(expAtt);
    const admittedAfterEvict = await acceptWsViaFetch(gateway);
    assert.strictEqual(admittedAfterEvict.status, 101);
    assert.strictEqual(pendingSockets[0].closed, true);
  });

  // F1-3: Watchdog firing between Authority Persist and serializeAttachment cannot fence in-flight registration
  await test('F1-3: Watchdog during Authority Persist window does not fence in-flight AGENT_REGISTER', async () => {
    const { gateway, setPutHook } = createLifecycleDO();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager as AuthManager;
    const { deviceId, token } = auth.registerDevice('InFlightDev', 'windows', ['local:read_file']);
    const acc = await acceptWsViaFetch(gateway);
    const ws = acc.ws!;

    const persistedBarrier = createBarrier();
    const releaseBarrier = createBarrier();
    setPutHook(async (k, v, origPut) => {
      await origPut(k, v);
      if (hasAuthorityKey(k)) {
        persistedBarrier.resolve();
        await releaseBarrier.promise;
      }
    });

    const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
    }));
    await persistedBarrier.promise;
    setPutHook(undefined);
    (gateway as any).watchdogDueAt = Date.now() - 1;
    await gateway.alarm();
    assert.strictEqual(ws.closed, false, 'Watchdog must not close socket mid-registration persist');

    releaseBarrier.resolve();
    await regPromise;
    assert.strictEqual(ws.closed, false);
    assert.strictEqual(ws.sentMessages[0].type, 'AGENT_REGISTERED');
    assert.ok(ws.deserializeAttachment()?.sessionId);
    assert.strictEqual((gateway as any).sessionAuthority.get(deviceId), ws.deserializeAttachment().sessionId);
  });

  // F2: Residual stale / same-process superseded peer vs genuine healthy competing peer
  await test('F2: Authority missing ignores stale or same-process superseded peers but strictly rejects genuine competition', async () => {
    const { gateway, webSockets } = createLifecycleDO();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager as AuthManager;
    const { deviceId, token } = auth.registerDevice('F2Dev', 'windows', ['local:read_file']);
    const proofA = 'a'.repeat(64);
    const proofB = 'b'.repeat(64);

    // 1. Stale residual peer + healthy current socket (order [ws2, ws1] AND [ws1, ws2])
    const ws1 = new LifecycleMockWebSocket();
    webSockets.push(ws1);
    await gateway.webSocketMessage(ws1 as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'], reconnectProof: proofA, reconnectSequence: 1 }));
    const staleAtt = ws1.deserializeAttachment();
    staleAtt.lastHeartbeatAt = Date.now() - HEARTBEAT_TTL_MS - 10_000;
    ws1.serializeAttachment(staleAtt);

    const ws2 = new LifecycleMockWebSocket();
    webSockets.push(ws2);
    await gateway.webSocketMessage(ws2 as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'], reconnectProof: proofA, reconnectSequence: 2 }));
    ws1.closed = false;
    ws1.readyState = 1;
    (gateway as any).sessionAuthority.delete(deviceId);

    webSockets.splice(0, webSockets.length, ws2, ws1);
    await (gateway as any).runWatchdogStaleEviction(Date.now());
    assert.strictEqual(ws2.closeCode, 1008);
    assert.strictEqual(ws2.closeReason, 'Session fenced: authority missing');
    assert.strictEqual(ws1.closeCode, 1008);
    assert.strictEqual(ws1.closeReason, 'Session fenced');

    // 2. Healthy same-process superseded peer (seq 1) lingering behind seq 2
    webSockets.length = 0;
    const s1 = new LifecycleMockWebSocket();
    webSockets.push(s1);
    await gateway.webSocketMessage(s1 as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'], reconnectProof: proofA, reconnectSequence: 1 }));
    const s2 = new LifecycleMockWebSocket();
    webSockets.push(s2);
    await gateway.webSocketMessage(s2 as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'], reconnectProof: proofA, reconnectSequence: 2 }));
    s1.closed = false;
    s1.readyState = 1;
    (gateway as any).sessionAuthority.delete(deviceId);
    assert.strictEqual((gateway as any).sessionFenceReason(deviceId, s2), 'Session fenced: authority missing');
    assert.strictEqual((gateway as any).sessionFenceReason(deviceId, s1), 'Session fenced');

    // 3. Genuine competing healthy peer (different reconnectProofHash) MUST reject with 'Session fenced'
    const otherProc = new LifecycleMockWebSocket();
    otherProc.serializeAttachment({
      ...s2.deserializeAttachment(),
      sessionId: 'other-proc-session',
      reconnectProofHash: 'f'.repeat(64),
      reconnectSequence: 99
    });
    webSockets.push(otherProc);
    assert.strictEqual((gateway as any).sessionFenceReason(deviceId, s2), 'Session fenced');

    // 4. Genuine competing healthy peer with NO reconnectProofHash MUST reject with 'Session fenced'
    otherProc.serializeAttachment({
      ...s2.deserializeAttachment(),
      sessionId: 'legacy-competing-session',
      reconnectProofHash: undefined,
      reconnectSequence: undefined
    });
    assert.strictEqual((gateway as any).sessionFenceReason(deviceId, s2), 'Session fenced');
    void proofB;
  });

  // F3-1 & F3-2 & F3-3 & F3-4: Interleaving between Heartbeat, Disconnect, Authority Persist, Registration, and Preflight
  await test('F3: Interleaved disconnect, registration, in-flight heartbeat, close-during-persist, and preflight lock order', async () => {
    // F3-1: Disconnect SQLite offline cannot overwrite concurrent new registration online
    {
      const { gateway, webSockets } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('F3-1', 'windows', ['local:read_file']);
      const ws1 = new LifecycleMockWebSocket();
      webSockets.push(ws1);
      await gateway.webSocketMessage(ws1 as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));

      const storage = (gateway as any).storage;
      const origUpdateStatus = storage.updateDeviceStatus.bind(storage);
      const barrier = createBarrier();
      const release = createBarrier();
      let paused = false;
      storage.updateDeviceStatus = async (id: string, status: string, connAt?: number) => {
        if (!paused && id === deviceId && status === 'offline') {
          paused = true;
          barrier.resolve();
          await release.promise;
        }
        return origUpdateStatus(id, status, connAt);
      };

      const closePromise = gateway.webSocketClose(ws1 as any, 1006, 'Drop');
      await barrier.promise;

      const ws2 = new LifecycleMockWebSocket();
      webSockets.push(ws2);
      const regPromise = gateway.webSocketMessage(ws2 as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
      await new Promise(r => setImmediate(r));
      assert.strictEqual(ws2.sentMessages.length, 0, 'New registration must serialize behind disconnect gate');

      release.resolve();
      await Promise.all([closePromise, regPromise]);
      assert.strictEqual((await storage.getDevice(deviceId))?.status, 'online');
      assert.strictEqual(auth.getDevice(deviceId)?.status, 'online');
      assert.strictEqual((gateway as any).getActiveSession(deviceId)?.socket, ws2);
    }

    // F3-2: In-flight heartbeat cannot emit ACK after session disconnect
    {
      const { gateway, webSockets } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('F3-2', 'windows', ['local:read_file']);
      const ws1 = new LifecycleMockWebSocket();
      webSockets.push(ws1);
      await gateway.webSocketMessage(ws1 as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));

      const storage = (gateway as any).storage;
      const origHb = storage.updateDeviceHeartbeat.bind(storage);
      const hbBarrier = createBarrier();
      const releaseHb = createBarrier();
      let paused = false;
      storage.updateDeviceHeartbeat = async (id: string, ts: number) => {
        if (!paused && id === deviceId) {
          paused = true;
          hbBarrier.resolve();
          await releaseHb.promise;
        }
        return origHb(id, ts);
      };

      const hbPromise = gateway.webSocketMessage(ws1 as any, JSON.stringify({ type: 'AGENT_HEARTBEAT', messageId: 'hb-f32', deviceId }));
      await hbBarrier.promise;
      await gateway.webSocketClose(ws1 as any, 1006, 'Drop');
      releaseHb.resolve();
      await hbPromise;
      assert.strictEqual(ws1.sentMessages.some(m => m.type === 'AGENT_HEARTBEAT_ACK' && m.messageId === 'hb-f32'), false);
    }

    // F3-3: Socket closing between Authority Persist and serializeAttachment rolls back authority cleanly
    {
      const { gateway, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('F3-3', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;

      const persisted = createBarrier();
      const release = createBarrier();
      setPutHook(async (k, v, origPut) => {
        await origPut(k, v);
        if (hasAuthorityKey(k)) {
          persisted.resolve();
          await release.promise;
        }
      });

      const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
      await persisted.promise;
      setPutHook(undefined);
      ws.close(1006, 'Drop mid-persist');
      const closePromise = gateway.webSocketClose(ws as any, 1006, 'Drop mid-persist');
      release.resolve();
      await Promise.all([regPromise, closePromise]);

      assert.strictEqual((gateway as any).sessionAuthority.has(deviceId), false);
      assert.deepStrictEqual(kv.get('agent-session-authority-v1'), {});
      assert.strictEqual(ws.sentMessages.some(m => m.type === 'AGENT_REGISTERED'), false);
    }

    // F3-4: Recovery preflight with stale socket uses handleSocketDisconnectUnderGate without deadlock
    {
      const { gateway, webSockets } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('F3-4', 'windows', ['local:read_file']);
      const ws = new LifecycleMockWebSocket();
      webSockets.push(ws);
      await gateway.webSocketMessage(ws as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
      const att = ws.deserializeAttachment();
      att.lastHeartbeatAt = Date.now() - HEARTBEAT_TTL_MS - 10_000;
      ws.serializeAttachment(att);

      const res = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          previousInstanceId: 'a'.repeat(32),
          newInstanceId: 'b'.repeat(32),
          previousBootFingerprint: '1'.repeat(64),
          currentBootFingerprint: '2'.repeat(64),
          nonce: 'nonce-f34-no-deadlock'
        })
      }));
      assert.strictEqual(res.status, 200);
      assert.strictEqual(ws.closed, true);
      assert.strictEqual((gateway as any).sessionAuthority.has(deviceId), false);
    }
  });

  // F4: Alarm serialization, Kaggle poll concurrency, R2 retention cooldown, and error rearm safety
  await test('F4: Alarm rearm preserves concurrent Kaggle polls, earliest deadlines, R2 cooldown, and rearms on fault', async () => {
    // F4-1: Alarm pollKaggleTask + concurrent scheduleKagglePoll preserves task-2
    {
      const { gateway, kv } = createLifecycleDO();
      await (gateway as any).ready;
      await (gateway as any).scheduleKagglePoll('task-1', 'kernel-1', 1000);
      const polls = kv.get('devspace:kaggle-polls:v1');
      polls['task-1'].dueAt = Date.now() - 1000;
      kv.set('devspace:kaggle-polls:v1', polls);

      const entered = createBarrier();
      const release = createBarrier();
      const kb = (gateway as any).kaggleBackend;
      const origPoll = kb.pollKaggleTask.bind(kb);
      kb.pollKaggleTask = async (tid: string, slug: string, resched: boolean) => {
        if (tid === 'task-1') {
          entered.resolve();
          await release.promise;
        }
        return origPoll(tid, slug, resched);
      };

      const alarmPromise = gateway.alarm();
      await entered.promise;
      await (gateway as any).scheduleKagglePoll('task-2', 'kernel-2', 5000);
      release.resolve();
      await alarmPromise;

      const finalPolls = kv.get('devspace:kaggle-polls:v1') || {};
      assert.ok(finalPolls['task-2'], 'Concurrent scheduleKagglePoll entry must not be lost when alarm writes back');
    }

    // F4-2: Concurrent rearmUnifiedAlarm serializes and preserves earliest deadline
    {
      const { gateway, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('F4-2', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;
      await gateway.webSocketMessage(ws as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));

      const paused = createBarrier();
      const release = createBarrier();
      let intercepted = false;
      setPutHook(async (k, v, origPut) => {
        await origPut(k, v);
        if (!intercepted && k === 'agent-watchdog-deadline-v1') {
          intercepted = true;
          paused.resolve();
          await release.promise;
        }
      });

      const slowRearm = (gateway as any).rearmUnifiedAlarm();
      await paused.promise;
      setPutHook(undefined);
      const fastSchedule = (gateway as any).scheduleKagglePoll('task-fast', 'kernel-fast', 2000);
      await new Promise(r => setImmediate(r));
      release.resolve();
      await Promise.all([slowRearm, fastSchedule]);

      const finalAlarm = kv.get('alarm');
      assert.ok(finalAlarm <= Date.now() + 3000, `Expected earliest ~2s Kaggle alarm, got delta=${finalAlarm - Date.now()}ms`);
    }

    // F4-3: Unrelated AGENT_REGISTER rearm does not pull R2 retention back to immediate spin
    {
      const { gateway, kv } = createLifecycleDO({ withR2: true });
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('F4-3', 'windows', ['local:read_file']);
      const taskStore = (gateway as any).taskStore as TaskStore;
      const task = taskStore.createTask({ backend: 'local', capability: 'local:read_file', targetDeviceId: deviceId, payload: {} });
      taskStore.claimTaskById(task.taskId, deviceId, undefined, 's-active');
      taskStore.startTask(task.taskId, deviceId, 's-active');

      await (gateway as any).storage.saveArtifactMetadata({
        id: 'art-old-active',
        taskId: task.taskId,
        name: 'old.bin',
        type: 'binary',
        sizeBytes: 512 * 1024,
        sha256: 'a'.repeat(64),
        createdAt: Date.now() - 8 * 24 * 60 * 60 * 1000
      });
      await gateway.alarm();
      const ws = (await acceptWsViaFetch(gateway)).ws!;
      await gateway.webSocketMessage(ws as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
      const afterRegister = kv.get('alarm');
      assert.ok(afterRegister >= Date.now() + 20_000, `Expected retention cooldown/watchdog >=20s, got delta=${afterRegister - Date.now()}ms`);
    }

    // F4-4: Fault during runWatchdogStaleEviction preserves watchdogDueAt and still rearms alarm in finally
    {
      const { gateway, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('F4-4', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;
      await gateway.webSocketMessage(ws as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
      const att = ws.deserializeAttachment();
      att.lastHeartbeatAt = Date.now() - HEARTBEAT_TTL_MS - 10_000;
      ws.serializeAttachment(att);
      await (gateway as any).scheduleKagglePoll('task-k4', 'kernel-k4', 20_000);
      (gateway as any).watchdogDueAt = Date.now() - 1;
      kv.delete('alarm');

      setPutHook(async (k, v, origPut) => {
        if (k === 'agent-session-authority-v1') throw new Error('Injected transient storage error');
        return origPut(k, v);
      });
      await assert.rejects(gateway.alarm(), /Injected transient storage error/);
      setPutHook(undefined);

      assert.ok(typeof kv.get('alarm') === 'number', 'Alarm must still be rearmed after watchdog fault');
      assert.ok(typeof (gateway as any).watchdogDueAt === 'number', 'watchdogDueAt must be preserved on fault');
    }
  });

  // Real LocalAgentClient Close Code / Reason negative & recovery verification
  await test('G03: Real LocalAgentClient Close Code / Reason matrix (1008 terminal vs authority missing vs 1000 transient)', async () => {
    const cases: Array<{
      name: string;
      registerFirst: boolean;
      closeCode: number;
      closeReason: string;
      expectReconnectDelay?: number;
      expectPolicyReject?: boolean;
      expectTransientReconnect?: boolean;
    }> = [
      { name: 'pre-register 1008 Session fenced', registerFirst: false, closeCode: 1008, closeReason: 'Session fenced', expectPolicyReject: true },
      { name: 'pre-register 1008 authority missing', registerFirst: false, closeCode: 1008, closeReason: 'Session fenced: authority missing', expectPolicyReject: true },
      { name: 'pre-register 1008 Registration timeout', registerFirst: false, closeCode: 1008, closeReason: 'Registration timeout', expectPolicyReject: true },
      { name: 'registered 1008 Session fenced (competing)', registerFirst: true, closeCode: 1008, closeReason: 'Session fenced', expectPolicyReject: true },
      { name: 'registered 1008 authority missing', registerFirst: true, closeCode: 1008, closeReason: 'Session fenced: authority missing', expectReconnectDelay: 60_000 },
      { name: 'registered 1000 Heartbeat timeout', registerFirst: true, closeCode: 1000, closeReason: 'Heartbeat timeout', expectTransientReconnect: true }
    ];

    for (const c of cases) {
      const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
      await new Promise<void>((res, rej) => { server.once('listening', res); server.once('error', rej); });
      const port = (server.address() as { port: number }).port;
      const rejections: string[] = [];
      const delays: Array<number | undefined> = [];

      server.on('connection', ws => {
        ws.on('message', raw => {
          const msg = JSON.parse(raw.toString());
          if (msg.type !== 'AGENT_REGISTER') return;
          if (c.registerFirst) {
            ws.send(JSON.stringify({ type: 'AGENT_REGISTERED', deviceId: 'matrix-dev', sessionId: 'sess-matrix' }));
          }
          ws.close(c.closeCode, c.closeReason);
        });
      });

      const client = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port}`,
        deviceId: 'matrix-dev',
        token: 'fixture-token',
        onPolicyRejected: reason => rejections.push(reason)
      });
      (client as any).scheduleReconnect = (delay?: number) => delays.push(delay);
      client.start();

      const deadline = Date.now() + 5000;
      while (rejections.length === 0 && delays.length === 0 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15));
      }
      await client.stop();
      for (const peer of server.clients) peer.terminate();
      await new Promise<void>(res => server.close(() => res()));

      if (c.expectPolicyReject) {
        assert.strictEqual(rejections.length, 1, c.name);
        assert.strictEqual(delays.length, 0, c.name);
      } else if (c.expectReconnectDelay !== undefined) {
        assert.deepStrictEqual(delays, [c.expectReconnectDelay], c.name);
        assert.strictEqual(rejections.length, 0, c.name);
      } else if (c.expectTransientReconnect) {
        assert.strictEqual(delays.length, 1, c.name);
        assert.strictEqual(delays[0], undefined, c.name);
        assert.strictEqual(rejections.length, 0, c.name);
      }
    }
  });

  // G03: Concurrent watchdog + AGENT_HEARTBEAT does not drop freshly heartbeated session; old close does not clear new authority
  await test('G03: Concurrent heartbeat refresh prevents stale eviction and stale close cannot clear new authority', async () => {
    const { gateway, webSockets } = createLifecycleDO();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager as AuthManager;
    const { deviceId, token } = auth.registerDevice('G03Dev', 'windows', ['local:read_file']);
    const ws = new LifecycleMockWebSocket();
    webSockets.push(ws);
    await gateway.webSocketMessage(ws as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
    const s1 = ws.deserializeAttachment().sessionId;

    // Fresh heartbeat just happened; handleSocketDisconnect with staleCheckNow must skip disconnecting
    const disconnected = await (gateway as any).handleSocketDisconnect(ws, 'ERROR', 1006, 'Heartbeat timeout or revoked session', Date.now());
    assert.strictEqual(disconnected, false);
    assert.strictEqual((gateway as any).sessionAuthority.get(deviceId), s1);

    // Revoked device must still fail closed even when sessionAuthority is missing
    const killSwitch = (gateway as any).killSwitch as KillSwitch;
    await killSwitch.revokeDevice(deviceId, 'Revoked test');
    (gateway as any).sessionAuthority.delete(deviceId);
    assert.strictEqual((gateway as any).sessionFenceReason(deviceId, ws), 'Session fenced');
  });

  // B01: Immutable peer classification in runWatchdogStaleEviction (both A/B and B/A orders)
  await test('B01: Immutable peer snapshot prevents A/B vs B/A order-dependent authority-missing leak across competing healthy peers', async () => {
    const proofA = 'a'.repeat(64);
    const proofB = 'b'.repeat(64);

    for (const order of ['A_B', 'B_A'] as const) {
      const { gateway, webSockets } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice(`B01Dev-${order}`, 'windows', ['local:read_file']);

      // Two genuine competing healthy sessions from different processes
      const wsA = new LifecycleMockWebSocket();
      webSockets.push(wsA);
      await gateway.webSocketMessage(wsA as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true, reconnectProof: proofA, reconnectSequence: 1
      }));

      const wsB = new LifecycleMockWebSocket();
      wsB.serializeAttachment({
        ...wsA.deserializeAttachment(),
        sessionId: `competing-b-${order}`,
        reconnectProofHash: crypto.createHash('sha256').update(proofB, 'ascii').digest('hex'),
        reconnectSequence: 1,
        connectedAt: Date.now(),
        lastHeartbeatAt: Date.now()
      });
      webSockets.push(wsB);

      // Authority missing while both healthy competing sockets remain open
      (gateway as any).sessionAuthority.delete(deviceId);
      if (order === 'A_B') {
        webSockets.splice(0, webSockets.length, wsA, wsB);
      } else {
        webSockets.splice(0, webSockets.length, wsB, wsA);
      }

      await (gateway as any).runWatchdogStaleEviction(Date.now());
      assert.strictEqual(wsA.closed, true, `${order}: wsA must be closed`);
      assert.strictEqual(wsB.closed, true, `${order}: wsB must be closed`);
      assert.strictEqual(wsA.closeCode, 1008, `${order}: wsA code`);
      assert.strictEqual(wsB.closeCode, 1008, `${order}: wsB code`);
      assert.strictEqual(wsA.closeReason, 'Session fenced', `${order}: wsA must NOT receive authority missing`);
      assert.strictEqual(wsB.closeReason, 'Session fenced', `${order}: wsB must NOT receive authority missing`);
    }

    // Preserve legitimate recovery for same-process newer sequence AND stale residual peer in BOTH [ws1, ws2] and [ws2, ws1] orders
    for (const order of ['1_2', '2_1'] as const) {
      const { gateway, webSockets } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice(`B01Resume-${order}`, 'windows', ['local:read_file']);

      const ws1 = new LifecycleMockWebSocket();
      webSockets.push(ws1);
      await gateway.webSocketMessage(ws1 as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true, reconnectProof: proofA, reconnectSequence: 1
      }));
      const ws2 = new LifecycleMockWebSocket();
      webSockets.push(ws2);
      await gateway.webSocketMessage(ws2 as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true, reconnectProof: proofA, reconnectSequence: 2
      }));
      ws1.closed = false;
      ws1.readyState = 1;
      (gateway as any).sessionAuthority.delete(deviceId);
      webSockets.splice(0, webSockets.length, ...(order === '1_2' ? [ws1, ws2] : [ws2, ws1]));

      await (gateway as any).runWatchdogStaleEviction(Date.now());
      assert.strictEqual(ws2.closeReason, 'Session fenced: authority missing', `${order}: higher seq must retain authority missing recovery`);
      assert.strictEqual(ws1.closeReason, 'Session fenced', `${order}: superseded seq must be fenced`);
    }

    for (const order of ['stale_healthy', 'healthy_stale'] as const) {
      const { gateway, webSockets } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice(`B01Stale-${order}`, 'windows', ['local:read_file']);

      const staleWs = new LifecycleMockWebSocket();
      webSockets.push(staleWs);
      await gateway.webSocketMessage(staleWs as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true, reconnectProof: proofA, reconnectSequence: 1
      }));
      const staleAtt = staleWs.deserializeAttachment();
      staleAtt.lastHeartbeatAt = Date.now() - HEARTBEAT_TTL_MS - 10_000;
      staleWs.serializeAttachment(staleAtt);

      const healthyWs = new LifecycleMockWebSocket();
      webSockets.push(healthyWs);
      await gateway.webSocketMessage(healthyWs as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true, reconnectProof: proofB, reconnectSequence: 1
      }));
      staleWs.closed = false;
      staleWs.readyState = 1;
      (gateway as any).sessionAuthority.delete(deviceId);
      webSockets.splice(0, webSockets.length, ...(order === 'stale_healthy' ? [staleWs, healthyWs] : [healthyWs, staleWs]));

      await (gateway as any).runWatchdogStaleEviction(Date.now());
      assert.strictEqual(healthyWs.closeReason, 'Session fenced: authority missing', `${order}: healthy socket must ignore stale residual peer`);
      assert.strictEqual(staleWs.closeReason, 'Session fenced', `${order}: stale socket must be fenced`);
    }
  });

  // B02: Durable rollback failures fail closed, preserve evidence across DO re-init, and cover atomic recovery + serializeAttachment failure
  await test('B02: Durable authority/reservation rollback failure & serializeAttachment failure fail closed across DO re-initialization', async () => {
    // B02-1: Authority persist succeeds -> socket closes mid-persist -> rollback persist fails -> fail-closed across DO re-init (even when KV uncertainty write also fails)
    {
      const { gateway, ctx, env, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('B02-AuthRollback', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;

      const initialPersisted = createBarrier();
      const releaseInitial = createBarrier();
      let persistCount = 0;
      setPutHook(async (k, v, origPut) => {
        if (hasAuthorityKey(k)) {
          persistCount++;
          if (persistCount === 1) {
            await origPut(k, v);
            initialPersisted.resolve();
            await releaseInitial.promise;
            return;
          }
          throw new Error('Injected rollback authority put failure');
        }
        if (k === 'agent-durable-uncertainty-v1') {
          throw new Error('Injected KV uncertainty write failure (tests SQLite audit fallback)');
        }
        return origPut(k, v);
      });

      const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      await initialPersisted.promise;
      ws.close(1006, 'Drop mid-persist');
      const closePromise = gateway.webSocketClose(ws as any, 1006, 'Drop mid-persist');
      releaseInitial.resolve();
      await Promise.all([regPromise, closePromise]);
      setPutHook(undefined);

      assert.strictEqual(ws.sentMessages.some(m => m.type === 'AGENT_REGISTERED'), false);
      assert.strictEqual((gateway as any).getActiveSession(deviceId), undefined, 'Must not expose active session when durable state uncertain');
      assert.throws(() => ((gateway as any).taskStore as TaskStore).claimTask(deviceId, ['local:read_file'], undefined, 'any'), /LOCAL_TASK_PERSISTENCE_UNAVAILABLE/);

      // Recovery admission must deny fail-closed
      const pfRes = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          previousInstanceId: 'a'.repeat(32),
          newInstanceId: 'b'.repeat(32),
          previousBootFingerprint: '1'.repeat(64),
          currentBootFingerprint: '2'.repeat(64),
          nonce: 'nonce-b02-auth-rollback'
        })
      }));
      assert.strictEqual(pfRes.status, 409);
      const pfBody = await pfRes.json() as any;
      assert.strictEqual(pfBody.admitted, false);
      assert.strictEqual(pfBody.reason, 'DURABLE_STATE_UNCERTAIN');

      // New registration attempt must be denied fail-closed
      const wsNext = (await acceptWsViaFetch(gateway)).ws!;
      await gateway.webSocketMessage(wsNext as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      assert.strictEqual(wsNext.closed, true);
      assert.ok(wsNext.sentMessages.some(m => m.error?.includes('DURABLE_STATE_UNCERTAIN')));

      // DO re-initialization must STILL fail closed via persisted SQLite/KV evidence
      const restartedDO = new GatewayDurableObject(ctx, env);
      await (restartedDO as any).ready;
      assert.strictEqual((restartedDO as any).getActiveSession(deviceId), undefined);
      assert.throws(() => ((restartedDO as any).taskStore as TaskStore).claimTask(deviceId, ['local:read_file'], undefined, 'any'), /LOCAL_TASK_PERSISTENCE_UNAVAILABLE/);
      const pfAfterRestart = await restartedDO.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          previousInstanceId: 'a'.repeat(32),
          newInstanceId: 'c'.repeat(32),
          previousBootFingerprint: '1'.repeat(64),
          currentBootFingerprint: '2'.repeat(64),
          nonce: 'nonce-b02-after-restart'
        })
      }));
      assert.strictEqual(pfAfterRestart.status, 409);
      assert.strictEqual(((await pfAfterRestart.json()) as any).reason, 'DURABLE_STATE_UNCERTAIN');

      // Explicit admin reconciliation restores clean state and survives DO re-initialization
      const healthBeforeRec = await restartedDO.fetch(new Request('https://gw.test/admin/health', {
        method: 'GET',
        headers: { 'X-Admin-Secret': env.ADMIN_SECRET }
      }));
      assert.strictEqual(healthBeforeRec.status, 200);
      const healthJson = await healthBeforeRec.json() as any;
      const uncertaintyEntry = (healthJson.uncertainDurableDevices || []).find((u: any) => u.deviceId === deviceId);
      assert.ok(uncertaintyEntry && typeof uncertaintyEntry.stateVersion === 'string' && uncertaintyEntry.stateVersion.length > 0);
      const recRes = await restartedDO.fetch(new Request(`https://gw.test/admin/devices/${deviceId}/reconcile-durable-state`, {
        method: 'POST',
        headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operator: 'test-admin', evidence: 'Verified offline', stateVersion: uncertaintyEntry.stateVersion })
      }));
      assert.strictEqual(recRes.status, 200);
      const recoveredDO = new GatewayDurableObject(ctx, env);
      await (recoveredDO as any).ready;
      const wsClean = (await acceptWsViaFetch(recoveredDO)).ws!;
      await recoveredDO.webSocketMessage(wsClean as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      assert.strictEqual(wsClean.sentMessages.some(m => m.type === 'AGENT_REGISTERED'), true);
      assert.strictEqual(kv.get('agent-durable-uncertainty-v1')?.[deviceId], undefined);
      assert.strictEqual(kv.get('agent-pending-registration-v1')?.[deviceId], undefined);
    }

    // B02-2: Atomic recovery reservation + authority rollback failure
    {
      const { gateway, ctx, env, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('B02-AtomicRollback', 'windows', ['local:read_file']);
      const prevInst = '1'.repeat(32);
      const newInst = '2'.repeat(32);
      const prevBoot = '3'.repeat(64);
      const curBoot = '4'.repeat(64);

      const pfRes = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          previousInstanceId: prevInst,
          newInstanceId: newInst,
          previousBootFingerprint: prevBoot,
          currentBootFingerprint: curBoot,
          nonce: 'nonce-b02-atomic-pf'
        })
      }));
      assert.strictEqual(pfRes.status, 200);
      const pf = await pfRes.json() as any;

      const ws = (await acceptWsViaFetch(gateway)).ws!;
      const initialAtomicPersisted = createBarrier();
      const releaseAtomic = createBarrier();
      let atomicCount = 0;
      setPutHook(async (k, v, origPut) => {
        if (k && typeof k === 'object' && 'agent-recovery-reservations-v1' in k && 'agent-session-authority-v1' in k) {
          atomicCount++;
          if (atomicCount === 1) {
            await origPut(k, v);
            initialAtomicPersisted.resolve();
            await releaseAtomic.promise;
            return;
          }
          throw new Error('Injected atomic recovery rollback failure');
        }
        return origPut(k, v);
      });

      const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true,
        recoveryTicket: pf.recoveryTicket, recoveryEpoch: pf.recoveryEpoch, recoveryNonce: pf.recoveryNonce,
        previousInstanceId: prevInst, newInstanceId: newInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
      }));
      await initialAtomicPersisted.promise;
      ws.close(1006, 'Drop mid-atomic-persist');
      const closePromise = gateway.webSocketClose(ws as any, 1006, 'Drop mid-atomic-persist');
      releaseAtomic.resolve();
      await Promise.all([regPromise, closePromise]);
      setPutHook(undefined);

      assert.ok(kv.get('agent-durable-uncertainty-v1')?.[deviceId], 'KV uncertainty marker must be persisted');
      const restartedDO = new GatewayDurableObject(ctx, env);
      await (restartedDO as any).ready;
      const pfBlocked = await restartedDO.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          previousInstanceId: prevInst,
          newInstanceId: '5'.repeat(32),
          previousBootFingerprint: prevBoot,
          currentBootFingerprint: curBoot,
          nonce: 'nonce-b02-atomic-blocked'
        })
      }));
      assert.strictEqual(pfBlocked.status, 409);
      assert.strictEqual(((await pfBlocked.json()) as any).reason, 'DURABLE_STATE_UNCERTAIN');
    }

    // B02-3: serializeAttachment failure after persistence succeeds (A: clean rollback + DO re-init, B: rollback also fails -> fail-closed)
    {
      // Subcase A: serializeAttachment throws, rollback persist succeeds
      const { gateway, ctx, env, kv } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('B02-AttachClean', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;
      ws.serializeAttachment = () => { throw new Error('Injected serializeAttachment failure'); };

      await gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      assert.strictEqual(ws.closed, true);
      assert.strictEqual(ws.closeCode, 1011);
      assert.ok(ws.sentMessages.some(m => m.error === 'RECOVERY_PERSISTENCE_FAILED'));
      assert.strictEqual((gateway as any).sessionAuthority.has(deviceId), false);
      assert.deepStrictEqual(kv.get('agent-session-authority-v1'), {});
      assert.strictEqual((gateway as any).isDurableStateUncertain(deviceId), false);

      // Re-init recovers clean state and allows registration
      const woken = new GatewayDurableObject(ctx, env);
      await (woken as any).ready;
      const ws2 = (await acceptWsViaFetch(woken)).ws!;
      await woken.webSocketMessage(ws2 as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      assert.strictEqual(ws2.sentMessages.some(m => m.type === 'AGENT_REGISTERED'), true);

      // Subcase B: serializeAttachment throws AND rollback persist fails -> fail-closed
      const d2 = auth.registerDevice('B02-AttachRollbackFail', 'windows', ['local:read_file']);
      const wsFail = (await acceptWsViaFetch(woken)).ws!;
      wsFail.serializeAttachment = () => { throw new Error('Injected serializeAttachment failure 2'); };
      let authorityPuts = 0;
      const origPut = ctx.storage.put;
      ctx.storage.put = async (k: any, v?: any) => {
        if (hasAuthorityKey(k)) {
          authorityPuts++;
          if (authorityPuts === 2) throw new Error('Injected rollback put failure after attach error');
        }
        return origPut(k, v);
      };
      await woken.webSocketMessage(wsFail as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId: d2.deviceId, token: d2.token, capabilities: ['local:read_file']
      }));
      ctx.storage.put = origPut;
      assert.strictEqual(wsFail.closed, true);
      assert.strictEqual(wsFail.closeCode, 1011);
      assert.ok(wsFail.sentMessages.some(m => m.error?.includes('DURABLE_STATE_UNCERTAIN')));
      assert.strictEqual((woken as any).isDurableStateUncertain(d2.deviceId), true);
      assert.throws(() => ((woken as any).taskStore as TaskStore).claimTask(d2.deviceId, ['local:read_file'], undefined, 's'), /LOCAL_TASK_PERSISTENCE_UNAVAILABLE/);
    }
  });

  // B03: In-flight registration 20s deadline covers async pre-checks (listTasks) and Authority Persist, avoids permanent pending sockets & alarm spin
  await test('B03: Pending registration 20s deadline covers async listTasks and Authority Persist without permanent pending socket or alarm spin', async () => {
    assert.strictEqual(MAX_PENDING_AGENT_SOCKETS, 64);

    // B03-1: listTasks delayed past 20s deadline; watchdog fires mid-listTasks, closes pending socket, and does not spin alarm
    {
      const { gateway, kv } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('B03-ListTasksDelay', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;

      const listEntered = createBarrier();
      const releaseList = createBarrier();
      const storage = (gateway as any).storage;
      const origListTasks = storage.listTasks.bind(storage);
      storage.listTasks = async (filter?: any) => {
        listEntered.resolve();
        await releaseList.promise;
        return origListTasks(filter);
      };

      const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      await listEntered.promise;

      // Unregistered in-flight socket must have zero execution authority
      const task = ((gateway as any).taskStore as TaskStore).createTask({
        backend: 'local', capability: 'local:read_file', targetDeviceId: deviceId, payload: { path: 'x' }
      });
      const probeWs = ws;
      const regEntry = (gateway as any).inFlightRegistrations.get(probeWs);
      assert.ok(regEntry, 'inFlightRegistrations entry must exist during listTasks');

      // Expire the 20s deadline while listTasks is still pending, then run alarm()
      const expiredDeadline = Date.now() - 1;
      regEntry.registrationDeadlineAt = expiredDeadline;
      const att = ws.deserializeAttachment();
      att.registrationDeadlineAt = expiredDeadline;
      ws.serializeAttachment(att);

      await gateway.alarm();
      assert.strictEqual(ws.closed, true, 'Watchdog must evict expired in-flight pending socket');
      assert.strictEqual(ws.closeCode, 1008);
      assert.strictEqual(ws.closeReason, 'Registration timeout');
      assert.strictEqual(kv.get('alarm'), undefined, 'Expired in-flight socket must not cause unlimited immediate alarm rearm');

      releaseList.resolve();
      await regPromise;
      assert.strictEqual((gateway as any).sessionAuthority.has(deviceId), false);
      assert.strictEqual(ws.sentMessages.some(m => m.type === 'AGENT_REGISTERED'), false);
      assert.strictEqual(((gateway as any).taskStore as TaskStore).getTask(task.taskId)?.status, 'queued');
    }

    // B03-2: listTasks itself finishes after deadline (without intermediate alarm) -> rejects registration without publishing session
    {
      const { gateway } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('B03-PostListTasksExpired', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;

      const storage = (gateway as any).storage;
      const origListTasks = storage.listTasks.bind(storage);
      storage.listTasks = async (filter?: any) => {
        const regEntry = (gateway as any).inFlightRegistrations.get(ws);
        regEntry.registrationDeadlineAt = Date.now() - 5;
        return origListTasks(filter);
      };

      await gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      assert.strictEqual(ws.closed, true);
      assert.strictEqual(ws.closeCode, 1008);
      assert.strictEqual(ws.closeReason, 'Registration timeout');
      assert.strictEqual((gateway as any).sessionAuthority.has(deviceId), false);
      assert.strictEqual(ws.sentMessages.some(m => m.type === 'AGENT_REGISTERED'), false);
    }

    // B03-3: Authority Persist exceeds 20s deadline -> rolls back persisted authority cleanly via B02 & publishes no session
    {
      const { gateway, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('B03-PersistTimeout', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;

      let authorityPuts = 0;
      setPutHook(async (k, v, origPut) => {
        await origPut(k, v);
        if (hasAuthorityKey(k)) {
          authorityPuts++;
          if (authorityPuts === 1) {
            // Simulate persist taking past the 20s registration deadline
            const regEntry = (gateway as any).inFlightRegistrations.get(ws);
            regEntry.registrationDeadlineAt = Date.now() - 1;
          }
        }
      });

      await gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      setPutHook(undefined);

      assert.strictEqual(authorityPuts, 2, 'Initial persist + safe rollback persist must both execute');
      assert.strictEqual(ws.closed, true);
      assert.strictEqual(ws.closeCode, 1008);
      assert.strictEqual(ws.closeReason, 'Registration timeout');
      assert.strictEqual((gateway as any).sessionAuthority.has(deviceId), false);
      assert.deepStrictEqual(kv.get('agent-session-authority-v1'), {});
      assert.strictEqual(ws.sentMessages.some(m => m.type === 'AGENT_REGISTERED'), false);
      assert.strictEqual((gateway as any).isDurableStateUncertain(deviceId), false);
    }
  });

  // B04: Alarm cleanup fault tolerance, non-silent rearm fault propagation, and concurrent same-task earlier/equal dueAt updates
  await test('B04: Alarm handles R2 cleanup exceptions, propagates rearm storage faults, and preserves same-task earlier/equal dueAt polls', async () => {
    // B04-1: R2 cleanup throws -> watchdog & Kaggle poll still execute, alarm rearms with retention cooldown + watchdog, and alarm() rejects
    {
      const { gateway, kv, webSockets } = createLifecycleDO({ withR2: true });
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('B04-CleanupFault', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;
      await gateway.webSocketMessage(ws as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
      const att = ws.deserializeAttachment();
      att.lastHeartbeatAt = Date.now() - HEARTBEAT_TTL_MS - 10_000;
      ws.serializeAttachment(att);
      (gateway as any).watchdogDueAt = Date.now() - 1;

      await (gateway as any).storage.saveArtifactMetadata({
        id: 'art-expired-fault',
        taskId: 'task-finished',
        name: 'exp.bin',
        type: 'binary',
        sizeBytes: 512 * 1024,
        sha256: 'e'.repeat(64),
        createdAt: Date.now() - 8 * 24 * 60 * 60 * 1000
      });
      // Inject exception from listPendingRetentionArtifacts (simulating R2 retention cleanup exception)
      (gateway as any).storage.listPendingRetentionArtifacts = () => {
        throw new Error('Injected R2 cleanup failure');
      };
      kv.delete('alarm');

      await assert.rejects(gateway.alarm(), /Injected R2 cleanup failure/);
      assert.strictEqual(ws.closed, true, 'Watchdog stale eviction must still execute when cleanup throws');
      const rearmedAt = kv.get('alarm');
      assert.ok(typeof rearmedAt === 'number' && rearmedAt >= Date.now() + 55_000, `R2 retention cooldown must be preserved (got delta=${rearmedAt - Date.now()}ms)`);
      assert.strictEqual(webSockets.filter(s => !s.closed).length, 0);

      // Healthy active session keeps 30s watchdog deadline even when cleanup throws
      const healthyWs = (await acceptWsViaFetch(gateway)).ws!;
      await gateway.webSocketMessage(healthyWs as any, JSON.stringify({ type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'] }));
      await assert.rejects(gateway.alarm(), /Injected R2 cleanup failure/);
      const rearmedWithWatchdog = kv.get('alarm');
      assert.ok(typeof rearmedWithWatchdog === 'number' && rearmedWithWatchdog >= Date.now() + 25_000 && rearmedWithWatchdog <= Date.now() + 35_000,
        `Watchdog deadline (~30s) must be preserved on cleanup failure (got delta=${rearmedWithWatchdog - Date.now()}ms)`);
      assert.strictEqual(healthyWs.closed, false);
    }

    // B04-2: Alarm rearm storage fault is NOT silently ignored
    {
      const { gateway, ctx } = createLifecycleDO();
      await (gateway as any).ready;
      await (gateway as any).scheduleKagglePoll('task-b04-rearm', 'kernel-b04', 5000);
      const origSetAlarm = ctx.storage.setAlarm;
      ctx.storage.setAlarm = async () => {
        throw new Error('Injected setAlarm storage fault');
      };

      await assert.rejects(gateway.alarm(), /Injected setAlarm storage fault/);
      ctx.storage.setAlarm = origSetAlarm;
      const logs = await (gateway as any).storage.getRecentAuditLogs(10);
      assert.ok(logs.some((l: any) => l.action === 'ALARM_REARM_FAILED'), 'ALARM_REARM_FAILED must be audited');

      // Dual fault: cleanup throws AND finally rearm fails -> throws combined ALARM_EXECUTION_AND_REARM_FAILED preserving both errors
      (gateway as any).cleanupExpiredArtifacts = async () => { throw new Error('Dual cleanup boom'); };
      ctx.storage.setAlarm = async () => { throw new Error('Dual setAlarm boom'); };
      await assert.rejects(gateway.alarm(), /ALARM_EXECUTION_AND_REARM_FAILED:.*Dual cleanup boom.*Dual setAlarm boom.*rearm failed: Dual setAlarm boom/);
      ctx.storage.setAlarm = origSetAlarm;
    }

    // B04-3: Same Kaggle task concurrently updated to an EARLIER dueAt while pollKaggleTask is in flight -> latest poll preserved
    {
      const { gateway, kv } = createLifecycleDO();
      await (gateway as any).ready;
      const baseNow = Date.now();
      await (gateway as any).scheduleKagglePoll('task-same-earlier', 'kernel-v1', 2000);
      const initialPolls = kv.get('devspace:kaggle-polls:v1');
      initialPolls['task-same-earlier'].dueAt = baseNow - 500;
      kv.set('devspace:kaggle-polls:v1', initialPolls);

      const entered = createBarrier();
      const release = createBarrier();
      const kb = (gateway as any).kaggleBackend;
      kb.pollKaggleTask = async (tid: string) => {
        if (tid === 'task-same-earlier') {
          entered.resolve();
          await release.promise;
        }
        return false; // old run finished; without seq/token guard this would delete the concurrent update!
      };

      const alarmPromise = gateway.alarm();
      await entered.promise;

      // Concurrent update writes an EARLIER dueAt (baseNow - 1000 < originalDueAt baseNow - 500)
      const OrigDateNow = Date.now;
      try {
        Date.now = () => baseNow - 2000;
        await (gateway as any).scheduleKagglePoll('task-same-earlier', 'kernel-v2-earlier', 1000);
      } finally {
        Date.now = OrigDateNow;
      }

      release.resolve();
      await alarmPromise;

      const finalPolls = kv.get('devspace:kaggle-polls:v1') || {};
      assert.ok(finalPolls['task-same-earlier'], 'Concurrently updated earlier poll must NOT be deleted by stale alarm outcome');
      assert.strictEqual(finalPolls['task-same-earlier'].kernelSlug, 'kernel-v2-earlier');
      assert.strictEqual(finalPolls['task-same-earlier'].dueAt, baseNow - 1000);
    }

    // B04-4: Same Kaggle task concurrently updated to the EXACT SAME dueAt while pollKaggleTask is in flight -> latest poll preserved
    {
      const { gateway, kv } = createLifecycleDO();
      await (gateway as any).ready;
      const fixedTs = Date.now();
      await (gateway as any).scheduleKagglePoll('task-same-equal', 'kernel-eq-v1', 2000);
      const initialPolls = kv.get('devspace:kaggle-polls:v1');
      initialPolls['task-same-equal'].dueAt = fixedTs - 100;
      kv.set('devspace:kaggle-polls:v1', initialPolls);

      const entered = createBarrier();
      const release = createBarrier();
      const kb = (gateway as any).kaggleBackend;
      kb.pollKaggleTask = async (tid: string) => {
        if (tid === 'task-same-equal') {
          entered.resolve();
          await release.promise;
        }
        return true; // old run returns true (would overwrite dueAt with +15000ms if not guarded!)
      };

      const alarmPromise = gateway.alarm();
      await entered.promise;

      const OrigDateNow = Date.now;
      try {
        // Produces exact same dueAt = (fixedTs - 1100) + 1000 = fixedTs - 100
        Date.now = () => fixedTs - 1100;
        await (gateway as any).scheduleKagglePoll('task-same-equal', 'kernel-eq-v2', 1000);
      } finally {
        Date.now = OrigDateNow;
      }

      release.resolve();
      await alarmPromise;

      const finalPolls = kv.get('devspace:kaggle-polls:v1') || {};
      assert.ok(finalPolls['task-same-equal']);
      assert.strictEqual(finalPolls['task-same-equal'].kernelSlug, 'kernel-eq-v2');
      assert.strictEqual(finalPolls['task-same-equal'].dueAt, fixedTs - 100, 'Equal dueAt concurrent update must NOT be overwritten by +15s poll outcome');
    }
  });

  // I02-1: Durable State — atomic uncommitted registration marker, dual SQLite+KV failure, re-init before attachment/commit, atomic recovery reservation consistency
  await test('I02-1: Atomic pending-registration marker enforces fail-closed across dual SQLite+KV failure and mid-persist/pre-commit DO re-init', async () => {
    // 1. Rollback fails AND BOTH SQLite audit_logs AND KV agent-durable-uncertainty-v1 fail -> pending marker still enforces fail-closed across DO re-init
    {
      const { gateway, ctx, env, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('I02-DualAuditKVFail', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;

      const storage = (gateway as any).storage;
      storage.appendAuditLog = async (ev: any) => {
        if (ev?.action === 'DURABLE_AUTHORITY_ROLLBACK_FAILED') {
          throw new Error('Injected SQLite audit_logs write failure');
        }
      };

      const initialPersisted = createBarrier();
      const releaseInitial = createBarrier();
      let authBatchCount = 0;
      setPutHook(async (k, v, origPut) => {
        if (hasAuthorityKey(k)) {
          authBatchCount++;
          if (authBatchCount === 1) {
            await origPut(k, v);
            initialPersisted.resolve();
            await releaseInitial.promise;
            return;
          }
          throw new Error('Injected rollback persistence failure');
        }
        if (k === 'agent-durable-uncertainty-v1') {
          throw new Error('Injected KV uncertainty write failure');
        }
        return origPut(k, v);
      });

      const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      await initialPersisted.promise;
      ws.close(1006, 'Drop mid-persist');
      const closePromise = gateway.webSocketClose(ws as any, 1006, 'Drop mid-persist');
      releaseInitial.resolve();
      await Promise.all([regPromise, closePromise]);
      setPutHook(undefined);

      assert.strictEqual(kv.get('agent-durable-uncertainty-v1'), undefined, 'KV uncertainty write failed as injected');
      assert.ok(kv.get('agent-pending-registration-v1')?.[deviceId], 'Atomic pending-registration marker must remain persisted');

      // Re-init DO with zero SQLite uncertainty rows and zero KV uncertainty record -> MUST STILL FAIL CLOSED!
      const restartedDO = new GatewayDurableObject(ctx, env);
      await (restartedDO as any).ready;
      assert.strictEqual((restartedDO as any).isDurableStateUncertain(deviceId), true);
      assert.strictEqual((restartedDO as any).getActiveSession(deviceId), undefined);
      assert.throws(() => ((restartedDO as any).taskStore as TaskStore).claimTask(deviceId, ['local:read_file'], undefined, 's'), /LOCAL_TASK_PERSISTENCE_UNAVAILABLE/);
      const pfRes = await restartedDO.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          previousInstanceId: 'a'.repeat(32),
          newInstanceId: 'b'.repeat(32),
          previousBootFingerprint: '1'.repeat(64),
          currentBootFingerprint: '2'.repeat(64),
          nonce: 'nonce-i02-dual-fail'
        })
      }));
      assert.strictEqual(pfRes.status, 409);
      assert.strictEqual(((await pfRes.json()) as any).reason, 'DURABLE_STATE_UNCERTAIN');
    }

    // 2. DO re-initialization AFTER Authority Persist and BEFORE serializeAttachment completes -> fail-closed
    {
      const { gateway, ctx, env, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('I02-ReinitPreAttach', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;

      const persisted = createBarrier();
      const holdBeforeAttach = createBarrier();
      setPutHook(async (k, v, origPut) => {
        await origPut(k, v);
        if (hasAuthorityKey(k)) {
          persisted.resolve();
          await holdBeforeAttach.promise;
        }
      });

      const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      await persisted.promise;
      setPutHook(undefined);

      assert.ok(kv.get('agent-pending-registration-v1')?.[deviceId], 'Pending marker must be durably present before attachment');
      // Simulate DO crash/re-init before serializeAttachment & commit complete
      const crashedAndRestarted = new GatewayDurableObject(ctx, env);
      await (crashedAndRestarted as any).ready;
      assert.strictEqual((crashedAndRestarted as any).isDurableStateUncertain(deviceId), true);
      assert.throws(() => ((crashedAndRestarted as any).taskStore as TaskStore).claimTask(deviceId, ['local:read_file'], undefined, 's'), /LOCAL_TASK_PERSISTENCE_UNAVAILABLE/);
      const wsNext = (await acceptWsViaFetch(crashedAndRestarted)).ws!;
      await crashedAndRestarted.webSocketMessage(wsNext as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      assert.strictEqual(wsNext.closed, true);
      assert.ok(wsNext.sentMessages.some(m => m.error?.includes('DURABLE_STATE_UNCERTAIN')));

      holdBeforeAttach.resolve();
      await regPromise;
    }

    // 3. DO re-initialization AFTER serializeAttachment and BEFORE Registration Commit clear completes -> fail-closed; commit clear failure rolls back cleanly or fails closed
    {
      const { gateway, ctx, env, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('I02-ReinitPreCommit', 'windows', ['local:read_file']);
      const ws = (await acceptWsViaFetch(gateway)).ws!;

      const commitReached = createBarrier();
      const releaseCommit = createBarrier();
      let failCommitPut = false;
      setPutHook(async (k, v, origPut) => {
        if (k === 'agent-pending-registration-v1') {
          if (!failCommitPut) {
            // Verify serializeAttachment already ran on ws before commit clear
            assert.ok(ws.deserializeAttachment()?.sessionId, 'serializeAttachment must already have executed before commit clear');
            commitReached.resolve();
            await releaseCommit.promise;
          }
          if (failCommitPut) {
            throw new Error('Injected commit clear failure');
          }
        }
        if (failCommitPut && (hasAuthorityKey(k) || k === 'agent-durable-uncertainty-v1')) {
          throw new Error('Injected rollback + KV failure');
        }
        return origPut(k, v);
      });

      const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file']
      }));
      await commitReached.promise;

      // Re-init BEFORE commit clear finishes -> must fail closed!
      const preCommitRestarted = new GatewayDurableObject(ctx, env);
      await (preCommitRestarted as any).ready;
      assert.strictEqual((preCommitRestarted as any).isDurableStateUncertain(deviceId), true);
      assert.throws(() => ((preCommitRestarted as any).taskStore as TaskStore).claimTask(deviceId, ['local:read_file'], undefined, 's'), /LOCAL_TASK_PERSISTENCE_UNAVAILABLE/);

      // Now inject failure on commit clear AND rollback -> must fail closed and reject AGENT_REGISTERED
      failCommitPut = true;
      releaseCommit.resolve();
      await regPromise;
      setPutHook(undefined);

      assert.strictEqual(ws.sentMessages.some(m => m.type === 'AGENT_REGISTERED'), false);
      assert.strictEqual(ws.closed, true);
      assert.strictEqual((gateway as any).isDurableStateUncertain(deviceId), true);
      assert.ok(kv.get('agent-pending-registration-v1')?.[deviceId]);
    }

    // 4. Atomic Recovery Reservation consistency across publish, rollback, and dual-fail restart
    {
      const { gateway, ctx, env, kv, setPutHook } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('I02-AtomicConsistency', 'windows', ['local:read_file']);
      const prevInst = 'a'.repeat(32);
      const newInst = 'b'.repeat(32);
      const prevBoot = 'c'.repeat(64);
      const curBoot = 'd'.repeat(64);

      const pfRes = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId, previousInstanceId: prevInst, newInstanceId: newInst,
          previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce: 'nonce-i02-atomic-cons'
        })
      }));
      assert.strictEqual(pfRes.status, 200);
      const pf = await pfRes.json() as any;

      const ws = (await acceptWsViaFetch(gateway)).ws!;
      const storage = (gateway as any).storage;
      storage.appendAuditLog = async (ev: any) => {
        if (ev?.action === 'DURABLE_AUTHORITY_ROLLBACK_FAILED') {
          throw new Error('Injected SQLite failure during atomic recovery rollback');
        }
      };

      const initialAtomicPersisted = createBarrier();
      const releaseAtomic = createBarrier();
      let atomicBatchCount = 0;
      setPutHook(async (k, v, origPut) => {
        if (k && typeof k === 'object' && 'agent-recovery-reservations-v1' in k && 'agent-session-authority-v1' in k && 'agent-pending-registration-v1' in k) {
          atomicBatchCount++;
          if (atomicBatchCount === 1) {
            await origPut(k, v);
            initialAtomicPersisted.resolve();
            await releaseAtomic.promise;
            return;
          }
          throw new Error('Injected atomic recovery rollback failure');
        }
        if (k === 'agent-durable-uncertainty-v1') {
          throw new Error('Injected KV uncertainty failure');
        }
        return origPut(k, v);
      });

      const regPromise = gateway.webSocketMessage(ws as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true,
        recoveryTicket: pf.recoveryTicket, recoveryEpoch: pf.recoveryEpoch, recoveryNonce: pf.recoveryNonce,
        previousInstanceId: prevInst, newInstanceId: newInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
      }));
      await initialAtomicPersisted.promise;
      ws.close(1006, 'Drop mid-atomic-persist');
      const closePromise = gateway.webSocketClose(ws as any, 1006, 'Drop mid-atomic-persist');
      releaseAtomic.resolve();
      await Promise.all([regPromise, closePromise]);
      setPutHook(undefined);

      // In-memory and KV must remain mutually consistent (both consumed_pending_commit + newSessionId + pending marker)
      const persistedRes = kv.get('agent-recovery-reservations-v1')?.[deviceId];
      const persistedAuth = kv.get('agent-session-authority-v1')?.[deviceId];
      const persistedPending = kv.get('agent-pending-registration-v1')?.[deviceId];
      assert.strictEqual(persistedRes?.status, 'consumed_pending_commit');
      assert.strictEqual(persistedRes?.consumedBySessionId, persistedAuth);
      assert.strictEqual(persistedPending?.sessionId, persistedAuth);
      assert.strictEqual((gateway as any).recoveryReservations.get(deviceId)?.consumedBySessionId, persistedAuth);
      assert.strictEqual((gateway as any).sessionAuthority.get(deviceId), persistedAuth);

      const restartedDO = new GatewayDurableObject(ctx, env);
      await (restartedDO as any).ready;
      assert.strictEqual((restartedDO as any).isDurableStateUncertain(deviceId), true);
      assert.strictEqual((restartedDO as any).recoveryReservations.get(deviceId)?.status, 'consumed_pending_commit');
    }
  });

  // I02-2: Admin Reconciliation strict boundaries (uncertainty-only, operator+evidence+stateVersion+eligibility, healthy untouched, persist-before-unblock)
  await test('I02-2: Admin durable reconciliation rejects healthy devices, validates operator/evidence/stateVersion/tasks, and never unblocks before persistence', async () => {
    const { gateway, ctx, env, kv, setPutHook } = createLifecycleDO();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager as AuthManager;
    const healthy = auth.registerDevice('I02-Healthy', 'windows', ['local:read_file']);
    const uncertain = auth.registerDevice('I02-Uncertain', 'windows', ['local:read_file', 'local:write_file']);

    // Connect healthy device
    const healthyWs = (await acceptWsViaFetch(gateway)).ws!;
    await gateway.webSocketMessage(healthyWs as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: healthy.deviceId, token: healthy.token, capabilities: ['local:read_file']
    }));
    const healthyAuthBefore = (gateway as any).sessionAuthority.get(healthy.deviceId);
    assert.ok(healthyAuthBefore);

    // 1. Healthy device without Durable Uncertainty record MUST be rejected without affecting connection or authority
    const healthyRecRes = await gateway.fetch(new Request(`https://gw.test/admin/devices/${healthy.deviceId}/reconcile-durable-state`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'op-1', evidence: 'mistaken call', stateVersion: 'v1' })
    }));
    assert.strictEqual(healthyRecRes.status, 409);
    assert.strictEqual(((await healthyRecRes.json()) as any).error, 'NO_DURABLE_UNCERTAINTY_RECORD');
    assert.strictEqual(healthyWs.closed, false, 'Healthy socket must remain open');
    assert.strictEqual((gateway as any).sessionAuthority.get(healthy.deviceId), healthyAuthBefore);

    // Put uncertain device into Durable Uncertainty via rollback failure
    const wsUnc = (await acceptWsViaFetch(gateway)).ws!;
    const persisted = createBarrier();
    const release = createBarrier();
    let uncPutCount = 0;
    setPutHook(async (k, v, origPut) => {
      if (hasAuthorityKey(k)) {
        uncPutCount++;
        if (uncPutCount === 1) {
          await origPut(k, v);
          persisted.resolve();
          await release.promise;
          return;
        }
        throw new Error('Injected rollback fail for admin test');
      }
      return origPut(k, v);
    });
    const regP = gateway.webSocketMessage(wsUnc as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: uncertain.deviceId, token: uncertain.token, capabilities: ['local:read_file', 'local:write_file']
    }));
    await persisted.promise;
    wsUnc.close(1006, 'Drop');
    const closeP = gateway.webSocketClose(wsUnc as any, 1006, 'Drop');
    release.resolve();
    await Promise.all([regP, closeP]);
    setPutHook(undefined);

    const healthJson = await (await gateway.fetch(new Request('https://gw.test/admin/health', {
      method: 'GET', headers: { 'X-Admin-Secret': env.ADMIN_SECRET }
    }))).json() as any;
    const rec = healthJson.uncertainDurableDevices.find((d: any) => d.deviceId === uncertain.deviceId);
    assert.ok(rec && rec.stateVersion);

    // 2. Missing operator, missing evidence, missing stateVersion, mismatched stateVersion -> rejected
    for (const [badBody, expectedCode, expectedErr] of [
      [{ evidence: 'ev', stateVersion: rec.stateVersion }, 400, 'OPERATOR_REQUIRED'],
      [{ operator: 'op', stateVersion: rec.stateVersion }, 400, 'EVIDENCE_REQUIRED'],
      [{ operator: 'op', evidence: 'ev' }, 400, 'STATE_VERSION_REQUIRED'],
      [{ operator: 'op', evidence: 'ev', stateVersion: 'wrong-version' }, 409, 'DURABLE_STATE_VERSION_MISMATCH']
    ] as const) {
      const r = await gateway.fetch(new Request(`https://gw.test/admin/devices/${uncertain.deviceId}/reconcile-durable-state`, {
        method: 'POST',
        headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody)
      }));
      assert.strictEqual(r.status, expectedCode);
      assert.strictEqual(((await r.json()) as any).error, expectedErr);
      assert.strictEqual((gateway as any).isDurableStateUncertain(uncertain.deviceId), true);
    }

    // 3. In-progress task blocks reconciliation
    const store = (gateway as any).taskStore as TaskStore;
    const activeTask = {
      taskId: 'i02-active-task',
      backend: 'local' as const,
      capability: 'local:read_file',
      requiredScope: 'local:read',
      status: 'running' as const,
      priority: 1,
      payload: { path: 'x' },
      retryPolicy: { maxRetries: 1, retryCount: 0, backoffMs: 1000, requeueOnStale: false },
      targetDeviceId: uncertain.deviceId,
      attempts: [{ id: 'att-active', attemptNumber: 1, status: 'running' as const, claimedBy: uncertain.deviceId, sessionId: 's-old', claimedAt: Date.now() }],
      activeAttemptId: 'att-active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      logs: [],
      artifacts: []
    };
    store.hydrate([activeTask]);
    await (gateway as any).storage.saveTask(activeTask);
    const activeBlockRes = await gateway.fetch(new Request(`https://gw.test/admin/devices/${uncertain.deviceId}/reconcile-durable-state`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'op', evidence: 'ev', stateVersion: rec.stateVersion })
    }));
    assert.strictEqual(activeBlockRes.status, 409);
    assert.strictEqual(((await activeBlockRes.json()) as any).error, 'INFLIGHT_TASK_ACTIVE');

    // Mark task terminal but leave an unresolved side-effect mutation (stale) -> still blocks reconciliation!
    const mutTask = {
      ...activeTask,
      taskId: 'i02-stale-mut-task',
      capability: 'local:write_file',
      requiredScope: 'local:write',
      status: 'stale' as const,
      attempts: [{ id: 'att-stale', attemptNumber: 1, status: 'interrupted' as const, claimedBy: uncertain.deviceId, sessionId: 's-old', claimedAt: Date.now() }],
      activeAttemptId: undefined
    };
    const resolvedActive = { ...activeTask, status: 'failed' as const, attempts: [{ id: 'att-active', attemptNumber: 1, status: 'failed' as const, claimedBy: uncertain.deviceId, sessionId: 's-old', claimedAt: Date.now() }], activeAttemptId: undefined };
    store.hydrate([resolvedActive, mutTask]);
    await (gateway as any).storage.saveTask(resolvedActive);
    await (gateway as any).storage.saveTask(mutTask);
    const mutBlockRes = await gateway.fetch(new Request(`https://gw.test/admin/devices/${uncertain.deviceId}/reconcile-durable-state`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'op', evidence: 'ev', stateVersion: rec.stateVersion })
    }));
    assert.strictEqual(mutBlockRes.status, 409);
    assert.strictEqual(((await mutBlockRes.json()) as any).error, 'UNRESOLVED_MUTATION_AUDIT_REQUIRED');

    // Acknowledge stale mutation first
    const ackRes = await gateway.fetch(new Request(`https://gw.test/admin/tasks/${mutTask.taskId}/acknowledge-stale`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: uncertain.deviceId, attemptId: 'att-stale', operator: 'op', evidence: 'verified disk' })
    }));
    assert.strictEqual(ackRes.status, 200);

    // 4. Persistence failure during reconcile MUST NOT unblock in memory or storage
    setPutHook(async (k, _v, origPut) => {
      if (k && typeof k === 'object' && 'agent-durable-uncertainty-v1' in k) {
        // Assert in-memory block is STILL active during persistence!
        assert.strictEqual((gateway as any).isDurableStateUncertain(uncertain.deviceId), true);
        assert.strictEqual(store.isDeviceLocalDispatchBlocked(uncertain.deviceId), true);
        throw new Error('Injected reconcile storage failure');
      }
      return origPut(k, _v);
    });
    const failedRec = await gateway.fetch(new Request(`https://gw.test/admin/devices/${uncertain.deviceId}/reconcile-durable-state`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'op', evidence: 'ev', stateVersion: rec.stateVersion })
    }));
    setPutHook(undefined);
    assert.strictEqual(failedRec.status, 500);
    assert.strictEqual((gateway as any).isDurableStateUncertain(uncertain.deviceId), true);
    assert.strictEqual(store.isDeviceLocalDispatchBlocked(uncertain.deviceId), true);

    // 5. Valid reconcile succeeds and leaves healthy device unaffected
    const okRec = await gateway.fetch(new Request(`https://gw.test/admin/devices/${uncertain.deviceId}/reconcile-durable-state`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'op', evidence: 'verified offline & clean', stateVersion: rec.stateVersion })
    }));
    assert.strictEqual(okRec.status, 200);
    assert.strictEqual((gateway as any).isDurableStateUncertain(uncertain.deviceId), false);
    assert.strictEqual(store.isDeviceLocalDispatchBlocked(uncertain.deviceId), false);
    assert.strictEqual(kv.get('agent-pending-registration-v1')?.[uncertain.deviceId], undefined);
    assert.strictEqual(healthyWs.closed, false);

    // Re-init confirms reconciliation persisted cleanly
    const restarted = new GatewayDurableObject(ctx, env);
    await (restarted as any).ready;
    assert.strictEqual((restarted as any).isDurableStateUncertain(uncertain.deviceId), false);
  });

  // N02-A: Admin reconciliation must retain durable block if appendAuditLog fails after KV update and DO re-initializes
  await test('N02-A: Admin reconciliation preserves persistent block across DO re-init when original block relied only on pending marker and appendAuditLog fails', async () => {
    const { gateway, ctx, env, kv } = createLifecycleDO();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager as AuthManager;
    const dev = auth.registerDevice('N02-A-Device', 'windows', ['local:read_file']);

    // Simulate original block relying ONLY on pending registration marker (both KV uncertainty backfill and SQLite audit failed)
    kv.set('agent-pending-registration-v1', {
      [dev.deviceId]: {
        deviceId: dev.deviceId,
        sessionId: 'sess-n02a',
        stateVersion: 'sess-n02a:1000',
        hadConsumedReservation: false,
        persistedAt: 1000
      }
    });

    const reinitFromPendingOnly = new GatewayDurableObject(ctx, env);
    await (reinitFromPendingOnly as any).ready;
    assert.strictEqual((reinitFromPendingOnly as any).isDurableStateUncertain(dev.deviceId), true);
    assert.strictEqual((reinitFromPendingOnly as any).taskStore.isDeviceLocalDispatchBlocked(dev.deviceId), true);

    const healthJson = await (await reinitFromPendingOnly.fetch(new Request('https://gw.test/admin/health', {
      method: 'GET', headers: { 'X-Admin-Secret': env.ADMIN_SECRET }
    }))).json() as any;
    const rec = healthJson.uncertainDurableDevices.find((d: any) => d.deviceId === dev.deviceId);
    assert.ok(rec && rec.stateVersion);

    // Inject appendAuditLog failure during admin reconciliation
    const origAppend = (reinitFromPendingOnly as any).storage.appendAuditLog.bind((reinitFromPendingOnly as any).storage);
    (reinitFromPendingOnly as any).storage.appendAuditLog = async () => {
      throw new Error('Injected appendAuditLog failure during admin reconciliation');
    };
    const recRes = await reinitFromPendingOnly.fetch(new Request(`https://gw.test/admin/devices/${dev.deviceId}/reconcile-durable-state`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator: 'op', evidence: 'ev', stateVersion: rec.stateVersion })
    }));
    (reinitFromPendingOnly as any).storage.appendAuditLog = origAppend;
    assert.strictEqual(recRes.status, 500);
    assert.strictEqual((reinitFromPendingOnly as any).isDurableStateUncertain(dev.deviceId), true);

    // Simulate DO reinitialization: persistent block MUST NOT be lost!
    const afterReinit = new GatewayDurableObject(ctx, env);
    await (afterReinit as any).ready;
    assert.strictEqual((afterReinit as any).isDurableStateUncertain(dev.deviceId), true, 'Persistent block must survive DO reinit after appendAuditLog failure');
    assert.strictEqual((afterReinit as any).taskStore.isDeviceLocalDispatchBlocked(dev.deviceId), true);
  });

  // N02-B: Pending registration barrier after serializeAttachment must not expose session, capabilities, or task claim before commit clear
  await test('N02-B: Provisional registration after serializeAttachment is fail-closed during pending commit-clear barrier and on clear failure', async () => {
    const { gateway, webSockets, setPutHook } = createLifecycleDO();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager as AuthManager;
    const dev = auth.registerDevice('N02-B-Device', 'windows', ['local:read_file']);

    const ws = new LifecycleMockWebSocket();
    webSockets.push(ws);

    let resolveBarrierEntered!: () => void;
    const barrierEntered = new Promise<void>(r => { resolveBarrierEntered = r; });
    let resolveReleaseBarrier!: () => void;
    const releaseBarrier = new Promise<void>(r => { resolveReleaseBarrier = r; });
    setPutHook(async (k, _v, origPut) => {
      if (k === 'agent-pending-registration-v1' && ws.deserializeAttachment()?.sessionId) {
        resolveBarrierEntered();
        await releaseBarrier;
        throw new Error('Injected pending commit clear failure');
      }
      return origPut(k, _v);
    });

    const regP = gateway.webSocketMessage(ws as any, JSON.stringify({
      type: 'AGENT_REGISTER',
      deviceId: dev.deviceId,
      token: dev.token,
      capabilities: ['local:read_file']
    }));

    await barrierEntered;

    // During Promise Barrier (after serializeAttachment, before persistPendingRegistrationCommits completes):
    assert.strictEqual((gateway as any).getActiveSession(dev.deviceId), undefined, 'getActiveSession must not expose provisional session');
    const connected = (gateway as any).taskRouter.connectionManager.getConnectedAgents({ healthyOnly: false });
    assert.strictEqual(connected.some((a: any) => a.deviceId === dev.deviceId), false, 'getConnectedAgents must not expose provisional capabilities');

    const routed = await (gateway as any).taskRouter.routeTaskSubmit(
      {
        backend: 'local',
        capability: 'local:read_file',
        payload: { path: 'test.txt' },
        targetDeviceId: dev.deviceId
      },
      ['tasks:submit', 'local:read'],
      'n02b-client'
    );
    assert.strictEqual(routed.task.status, 'queued', 'Provisional session must not claim or execute tasks');
    assert.strictEqual(ws.sentMessages.some((m: any) => m.type === 'TASK_ASSIGN'), false, 'No TASK_ASSIGN may be sent during barrier');

    resolveReleaseBarrier();
    await regP;
    setPutHook(undefined);

    // After commit clear failure & rollback: remain fail-closed
    assert.strictEqual(ws.closed, true);
    assert.strictEqual((gateway as any).getActiveSession(dev.deviceId), undefined);
    const connectedAfter = (gateway as any).taskRouter.connectionManager.getConnectedAgents({ healthyOnly: false });
    assert.strictEqual(connectedAfter.some((a: any) => a.deviceId === dev.deviceId), false);
    assert.strictEqual((gateway as any).sessionAuthority.get(dev.deviceId), undefined);
  });

  // I02-3: Watchdog final safety re-check (downgrade recoverable -> terminal on competing peer/authority/revocation/uncertainty; never upgrade terminal -> recoverable)
  await test('I02-3: Watchdog final safety re-check downgrades recoverable fencing on live changes and never upgrades terminal fencing', async () => {
    const proofA = 'a'.repeat(64);
    const proofB = 'b'.repeat(64);

    // Subcase A: Downgrade 'Session fenced: authority missing' -> 'Session fenced' if competing healthy peer appears before Phase 2 close
    for (const downgradeCause of ['competing_peer', 'authority_mismatch', 'revoked', 'durable_uncertainty'] as const) {
      const { gateway, webSockets } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice(`I02-Down-${downgradeCause}`, 'windows', ['local:read_file']);

      // First add a stale/revoked socket of a DIFFERENT device to trigger an async handleSocketDisconnect in Phase 2 before fencing wsTarget
      const otherDev = auth.registerDevice(`I02-Other-${downgradeCause}`, 'windows', ['local:read_file']);
      const wsTrigger = new LifecycleMockWebSocket();
      webSockets.push(wsTrigger);
      await gateway.webSocketMessage(wsTrigger as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId: otherDev.deviceId, token: otherDev.token, capabilities: ['local:read_file']
      }));
      const trigAtt = wsTrigger.deserializeAttachment();
      trigAtt.lastHeartbeatAt = Date.now() - HEARTBEAT_TTL_MS - 10_000;
      wsTrigger.serializeAttachment(trigAtt);

      const wsTarget = new LifecycleMockWebSocket();
      webSockets.push(wsTarget);
      await gateway.webSocketMessage(wsTarget as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true, reconnectProof: proofA, reconnectSequence: 1
      }));
      // Delete authority so Phase 1 classifies wsTarget as 'Session fenced: authority missing'
      (gateway as any).sessionAuthority.delete(deviceId);

      // Arrange order: [wsTrigger (stale_or_revoked -> awaits storage.updateDeviceStatus), wsTarget (fence)]
      webSockets.splice(0, webSockets.length, wsTrigger, wsTarget);

      const storage = (gateway as any).storage;
      const origUpdate = storage.updateDeviceStatus.bind(storage);
      let injected = false;
      storage.updateDeviceStatus = async (id: string, status: string, ts?: number) => {
        if (!injected && id === otherDev.deviceId && status === 'offline') {
          injected = true;
          if (downgradeCause === 'competing_peer') {
            const comp = new LifecycleMockWebSocket();
            comp.serializeAttachment({
              ...wsTarget.deserializeAttachment(),
              sessionId: 'new-competing-session',
              reconnectProofHash: proofB,
              reconnectSequence: 1
            });
            webSockets.push(comp);
          } else if (downgradeCause === 'authority_mismatch') {
            (gateway as any).sessionAuthority.set(deviceId, 'different-session-id');
          } else if (downgradeCause === 'revoked') {
            await (gateway as any).killSwitch.revokeDevice(deviceId, 'Revoked mid-watchdog');
          } else if (downgradeCause === 'durable_uncertainty') {
            (gateway as any).uncertainDurableDevices.set(deviceId, {
              deviceId,
              stateVersion: 'v-unc',
              reason: 'Injected uncertainty',
              failedOperation: 'authority_rollback',
              trigger: 'socket_closed_during_persist',
              persistedSessionId: 'x',
              hadConsumedReservation: false,
              error: 'err',
              recordedAt: Date.now()
            });
          }
        }
        return origUpdate(id, status, ts);
      };

      await (gateway as any).runWatchdogStaleEviction(Date.now());
      assert.strictEqual(wsTarget.closed, true, `${downgradeCause}: target socket must be closed`);
      assert.strictEqual(wsTarget.closeCode, 1008);
      assert.strictEqual(wsTarget.closeReason, 'Session fenced', `${downgradeCause}: must downgrade recoverable fencing to terminal 'Session fenced'`);
    }

    // Subcase B: Never upgrade terminal 'Session fenced' to recoverable just because another competing peer was closed in the same Watchdog round
    {
      const { gateway, webSockets } = createLifecycleDO();
      await (gateway as any).ready;
      const auth = (gateway as any).authManager as AuthManager;
      const { deviceId, token } = auth.registerDevice('I02-NoUpgrade', 'windows', ['local:read_file']);

      const wsA = new LifecycleMockWebSocket();
      webSockets.push(wsA);
      await gateway.webSocketMessage(wsA as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId, token, capabilities: ['local:read_file'],
        supportsAttemptFencing: true, reconnectProof: proofA, reconnectSequence: 1
      }));
      const wsB = new LifecycleMockWebSocket();
      wsB.serializeAttachment({
        ...wsA.deserializeAttachment(),
        sessionId: 'competing-session-b',
        reconnectProofHash: proofB,
        reconnectSequence: 1
      });
      webSockets.push(wsB);
      (gateway as any).sessionAuthority.delete(deviceId);
      webSockets.splice(0, webSockets.length, wsA, wsB);

      await (gateway as any).runWatchdogStaleEviction(Date.now());
      assert.strictEqual(wsA.closeCode, 1008);
      assert.strictEqual(wsB.closeCode, 1008);
      assert.strictEqual(wsA.closeReason, 'Session fenced');
      assert.strictEqual(wsB.closeReason, 'Session fenced', 'Closing wsA earlier in same round must NEVER upgrade wsB to recoverable');
    }
  });

  console.log(`Issue29 Watchdog Lifecycle Tests: ${passed} passed, ${failed} failed`);
  return { passed, failed };
}
