import * as assert from 'assert';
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
      if (k === 'agent-session-authority-v1') {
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
        if (k === 'agent-session-authority-v1') {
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

  console.log(`Issue29 Watchdog Lifecycle Tests: ${passed} passed, ${failed} failed`);
  return { passed, failed };
}
