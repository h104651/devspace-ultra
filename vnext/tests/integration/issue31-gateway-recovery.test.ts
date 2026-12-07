import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import WebSocket from 'ws';
import { GatewayDurableObject } from '../../src/cloudflare/gateway-durable-object';
import { SqlStorage } from '../../src/cloudflare/sqlite-storage-adapter';
import { GatewayServer } from '../../src/gateway/server';
import { LocalAgentClient } from '../../src/local-agent/client';

class TestMockSqlStorage implements SqlStorage {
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

  exec(query: string, ...params: any[]): { toArray(): any[]; one(): any; raw(): any } {
    const q = query.trim().toUpperCase();
    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX') || q.startsWith('ALTER TABLE')) {
      const m = query.match(/CREATE TABLE IF NOT EXISTS\s+([a-zA-Z0-9_]+)/i);
      if (m && !this.tables.has(m[1])) this.tables.set(m[1], new Map());
      return { toArray: () => [], one: () => null, raw: () => [] };
    }
    if (q.startsWith('INSERT')) {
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
        if (/WHERE\s+TASKID\s*=\s*\?/i.test(query)) {
          mapped = mapped.filter(t => t.taskId === String(params[0]));
        } else if (/WHERE\s+STATUS\s+IN\s*\(/i.test(query)) {
          const allowed = new Set(params.map(String));
          mapped = mapped.filter(t => allowed.has(t.status));
        }
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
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

class TestMockWebSocket {
  private attachment: any = null;
  public sentMessages: any[] = [];
  public closed = false;
  public closeCode?: number;
  public closeReason?: string;

  serializeAttachment(att: any) { this.attachment = structuredClone(att); }
  deserializeAttachment() { return this.attachment ? structuredClone(this.attachment) : null; }
  send(data: string) { this.sentMessages.push(JSON.parse(data)); }
  close(code?: number, reason?: string) {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }
}

function createDOEnv(sql = new TestMockSqlStorage(), kv = new Map<string, any>(), webSockets: TestMockWebSocket[] = []) {
  let atomicBatchPutCount = 0;
  const ctx = {
    storage: {
      sql,
      get: async (key: string) => kv.get(key),
      // Mirrors Cloudflare DurableObjectStorage.put(key, val) AND atomic put(entries) (arity <= 1)
      put: async (keyOrEntries: string | Record<string, any>, ...rest: any[]) => {
        if (typeof keyOrEntries === 'string') {
          kv.set(keyOrEntries, structuredClone(rest[0]));
        } else if (keyOrEntries && typeof keyOrEntries === 'object') {
          atomicBatchPutCount++;
          for (const [k, v] of Object.entries(keyOrEntries)) {
            kv.set(k, structuredClone(v));
          }
        }
      },
      setAlarm: async (when: number) => { kv.set('alarm', when); },
      deleteAlarm: async () => { kv.delete('alarm'); }
    },
    getWebSockets: () => webSockets.filter(ws => !ws.closed),
    acceptWebSocket: () => {},
    blockConcurrencyWhile: async (fn: () => Promise<void>) => { await fn(); }
  };
  const env = {
    MASTER_SECRET: 'issue31-master-secret-at-least-32-chars!!',
    ADMIN_SECRET: 'issue31-admin-secret-at-least-32-chars!!'
  };
  const gateway = new GatewayDurableObject(ctx, env as any);
  return { gateway, ctx, env, sql, kv, webSockets, getAtomicBatchPutCount: () => atomicBatchPutCount };
}

function hex32(tag: string) {
  return crypto.createHash('sha256').update(tag).digest('hex').slice(0, 32);
}
function hex64(tag: string) {
  return crypto.createHash('sha256').update(tag).digest('hex');
}

export async function runIssue31GatewayRecoveryTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      passed++;
    } catch (err) {
      console.error(`Issue31 Gateway Recovery Test FAILED (${name}):`, err);
      failed++;
    }
  }

  // 1. DO Auth boundary, ticket binding, replay, expiry, cooldown fence, renewal limit, atomic batch commit, commit gating & lost ACK
  await test('DO preflight, ticket binding, expiry/cooldown, replay, fence, atomic commit, and lost ACK', async () => {
    const { gateway, sql, kv, webSockets } = createDOEnv();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager;

    const dev1 = auth.registerDevice('WS1', 'windows', ['local:read', 'local:write', 'local:read_file', 'local:write_file'], 'ws1-dev');
    const dev2 = auth.registerDevice('WS2', 'windows', ['local:read', 'local:read_file'], 'ws2-dev');
    await (gateway as any).storage.saveDevice(dev1.record);
    await (gateway as any).storage.saveDevice(dev2.record);
    const client = auth.registerClient('MCP Client', ['local:read', 'tasks:submit']);

    const prevInst = hex32('inst-prev');
    const newInst = hex32('inst-new');
    const prevBoot = hex64('boot-1');
    const curBoot = hex64('boot-2');
    const nonce = 'nonce-' + hex32('n1').slice(0, 16);

    // Unauthenticated -> 401
    let res = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST', body: JSON.stringify({})
    }));
    assert.strictEqual(res.status, 401);

    // Client token -> 401
    res = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: dev1.deviceId, previousInstanceId: prevInst, newInstanceId: newInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce })
    }));
    assert.strictEqual(res.status, 401);

    // Cross-device spoofing -> 403
    res = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dev2.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: dev1.deviceId, previousInstanceId: prevInst, newInstanceId: newInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce })
    }));
    assert.strictEqual(res.status, 403);

    // Valid preflight for ws1-dev with persisted 120s cooldown delay
    res = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dev1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: dev1.deviceId, previousInstanceId: prevInst, newInstanceId: newInst,
        previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce,
        cooldownDelayMs: 120_000
      })
    }));
    assert.strictEqual(res.status, 200);
    const pf: any = await res.json();
    assert.strictEqual(pf.admitted, true);
    assert.strictEqual(pf.recoveryEpoch, 1);
    assert.ok(pf.fenceExpiresAt >= pf.expiresAt + 119_000, 'Fence must cover persisted cooldown without extending 30s ticket TTL');

    // Competing preflight from different instance while reservation active -> 409 ACTIVE_RECOVERY_RESERVATION_EXISTS
    const compPf = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dev1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: dev1.deviceId, previousInstanceId: prevInst, newInstanceId: hex32('inst-comp'), previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce })
    }));
    assert.strictEqual(compPf.status, 409);
    assert.strictEqual(((await compPf.json()) as any).reason, 'ACTIVE_RECOVERY_RESERVATION_EXISTS');

    // Competing normal ticketless AGENT_REGISTER -> fenced!
    const wsNormalFence = new TestMockWebSocket();
    webSockets.push(wsNormalFence);
    await gateway.webSocketMessage(wsNormalFence as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file']
    }));
    assert.strictEqual(wsNormalFence.closed, true);
    assert.ok(wsNormalFence.sentMessages.some(m => m.error?.includes('RECOVERY_FENCED')));

    // Wrong newInstanceId binding -> rejected
    const wsBadInst = new TestMockWebSocket();
    webSockets.push(wsBadInst);
    await gateway.webSocketMessage(wsBadInst as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file'],
      recoveryTicket: pf.recoveryTicket, recoveryEpoch: pf.recoveryEpoch, recoveryNonce: pf.recoveryNonce,
      previousInstanceId: prevInst, newInstanceId: hex32('inst-wrong'), previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
    }));
    assert.strictEqual(wsBadInst.closed, true);
    assert.ok(wsBadInst.sentMessages.some(m => m.error?.includes('RECOVERY_INSTANCE_BINDING_MISMATCH')));

    // Simulate 30s ticket expiry while 120s cooldown fence is STILL active!
    const storedMap = kv.get('agent-recovery-reservations-v1');
    storedMap[dev1.deviceId].expiresAt = Date.now() - 1000;
    (gateway as any).recoveryReservations.get(dev1.deviceId).expiresAt = Date.now() - 1000;

    // Expired ticket MUST be rejected on AGENT_REGISTER
    const wsExpired = new TestMockWebSocket();
    webSockets.push(wsExpired);
    await gateway.webSocketMessage(wsExpired as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file'],
      recoveryTicket: pf.recoveryTicket, recoveryEpoch: 1, recoveryNonce: pf.recoveryNonce,
      previousInstanceId: prevInst, newInstanceId: newInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
    }));
    assert.strictEqual(wsExpired.closed, true);
    assert.ok(wsExpired.sentMessages.some(m => m.error?.includes('RECOVERY_TICKET_EXPIRED')));

    // Competing normal registration is STILL fenced by cooldown fenceExpiresAt!
    const wsCooldownFence = new TestMockWebSocket();
    webSockets.push(wsCooldownFence);
    await gateway.webSocketMessage(wsCooldownFence as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file']
    }));
    assert.strictEqual(wsCooldownFence.closed, true);
    assert.ok(wsCooldownFence.sentMessages.some(m => m.error?.includes('RECOVERY_FENCED')));

    // Renewal after cooldown (up to limit 3 renewals) mints fresh 30s ticket!
    let latestTicket = pf.recoveryTicket;
    let latestNonce = pf.recoveryNonce;
    for (let r = 1; r <= 3; r++) {
      const rNonce = 'renew-' + hex32(`rn-${r}`).slice(0, 16);
      const rRes = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${dev1.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: dev1.deviceId, previousInstanceId: prevInst, newInstanceId: newInst,
          previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot,
          nonce: rNonce, phase: 'renew', recoveryEpoch: 1
        })
      }));
      assert.strictEqual(rRes.status, 200);
      const rBody: any = await rRes.json();
      assert.strictEqual(rBody.renewalCount, r);
      latestTicket = rBody.recoveryTicket;
      latestNonce = rBody.recoveryNonce;
    }
    // 4th renewal -> 409 RECOVERY_RENEWAL_LIMIT_EXCEEDED
    const r4 = await gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dev1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: dev1.deviceId, previousInstanceId: prevInst, newInstanceId: newInst,
        previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot,
        nonce: 'renew-over-limit-12345', phase: 'renew', recoveryEpoch: 1
      })
    }));
    assert.strictEqual(r4.status, 409);

    // Cold-start DO before AGENT_REGISTER to verify reservation survives DO eviction!
    const { gateway: coldDO, getAtomicBatchPutCount } = createDOEnv(sql, kv, webSockets);
    await (coldDO as any).ready;

    // Queue a read-only task before registration
    const coldStore = (coldDO as any).taskStore;
    const queuedTask = coldStore.createTask({ backend: 'local', capability: 'local:read_file', targetDeviceId: dev1.deviceId, payload: { path: 'a.txt' } });

    // Valid recovery registration on cold-started DO (must use atomic multi-key batch put!)
    const wsRec = new TestMockWebSocket();
    webSockets.push(wsRec);
    await coldDO.webSocketMessage(wsRec as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file'],
      supportsAttemptFencing: true,
      recoveryTicket: latestTicket, recoveryEpoch: 1, recoveryNonce: latestNonce,
      previousInstanceId: prevInst, newInstanceId: newInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
    }));
    assert.ok(getAtomicBatchPutCount() >= 1, 'DO must atomically persist reservation consumption + sessionAuthority in one batch put');
    const regMsg = wsRec.sentMessages.find(m => m.type === 'AGENT_REGISTERED');
    assert.ok(regMsg);
    assert.strictEqual(regMsg.recoveryCommitRequired, true);
    assert.strictEqual(regMsg.recoveryEpoch, 1);

    // Replay of consumed ticket must be rejected even while session is open
    const wsReplayOpen = new TestMockWebSocket();
    webSockets.push(wsReplayOpen);
    await coldDO.webSocketMessage(wsReplayOpen as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file'],
      recoveryTicket: latestTicket, recoveryEpoch: 1, recoveryNonce: latestNonce,
      previousInstanceId: prevInst, newInstanceId: newInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
    }));
    assert.strictEqual(wsReplayOpen.closed, true);

    // TASK_CLAIM_POLL BEFORE AGENT_RECOVERY_COMMIT_ACK -> BLOCKED!
    await coldDO.webSocketMessage(wsRec as any, JSON.stringify({
      type: 'TASK_CLAIM_POLL', deviceId: dev1.deviceId, supportedCapabilities: ['local:read_file']
    }));
    assert.ok(wsRec.sentMessages.some(m => m.error?.includes('RECOVERY_COMMIT_REQUIRED')));
    assert.strictEqual(coldStore.getTask(queuedTask.taskId)?.status, 'queued');

    // Simulate lost ACK / disconnect before commit -> sessionAuthority cleared, reservation stays consumed_pending_commit!
    wsRec.close(1006, 'Simulated ACK loss');
    await coldDO.webSocketClose(wsRec as any, 1006, 'Simulated ACK loss');
    assert.strictEqual((coldDO as any).sessionAuthority.has(dev1.deviceId), false);
    assert.strictEqual(coldStore.getTask(queuedTask.taskId)?.status, 'queued');

    // Competing unticketed normal registration while commit is unconfirmed -> FENCED!
    const wsUnconfirmedBypass = new TestMockWebSocket();
    webSockets.push(wsUnconfirmedBypass);
    await coldDO.webSocketMessage(wsUnconfirmedBypass as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file']
    }));
    assert.strictEqual(wsUnconfirmedBypass.closed, true);
    assert.ok(wsUnconfirmedBypass.sentMessages.some(m => m.error?.includes('RECOVERY_FENCED')));

    // Replay of consumed ticket after disconnect -> explicitly RECOVERY_TICKET_REPLAYED!
    const wsReplayAfter = new TestMockWebSocket();
    webSockets.push(wsReplayAfter);
    await coldDO.webSocketMessage(wsReplayAfter as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file'],
      recoveryTicket: latestTicket, recoveryEpoch: 1, recoveryNonce: latestNonce,
      previousInstanceId: prevInst, newInstanceId: newInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
    }));
    assert.strictEqual(wsReplayAfter.closed, true);
    assert.ok(wsReplayAfter.sentMessages.some(m => m.error?.includes('RECOVERY_TICKET_REPLAYED')));

    // New recovery preflight superseding interrupted unconfirmed recovery gets epoch 2, registers, commits, then claims task!
    const pf2Res = await coldDO.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dev1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: dev1.deviceId, previousInstanceId: prevInst, newInstanceId: hex32('inst-new-2'),
        previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce: 'nonce-epoch2-123456',
        supersedeInterruptedRecovery: {
          interruptedInstanceId: newInst,
          recoveryEpoch: 1,
          recoveryNonce: latestNonce
        }
      })
    }));
    assert.strictEqual(pf2Res.status, 200);
    const pf2: any = await pf2Res.json();
    assert.strictEqual(pf2.recoveryEpoch, 2);

    const wsRec2 = new TestMockWebSocket();
    webSockets.push(wsRec2);
    await coldDO.webSocketMessage(wsRec2 as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: dev1.deviceId, token: dev1.token, capabilities: ['local:read_file'],
      supportsAttemptFencing: true,
      recoveryTicket: pf2.recoveryTicket, recoveryEpoch: 2, recoveryNonce: pf2.recoveryNonce,
      previousInstanceId: prevInst, newInstanceId: hex32('inst-new-2'), previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
    }));
    const reg2 = wsRec2.sentMessages.find(m => m.type === 'AGENT_REGISTERED');
    assert.ok(reg2);

    await coldDO.webSocketMessage(wsRec2 as any, JSON.stringify({
      type: 'AGENT_RECOVERY_COMMIT_ACK', deviceId: dev1.deviceId, sessionId: reg2.sessionId, recoveryEpoch: 2
    }));
    assert.ok(wsRec2.sentMessages.some(m => m.type === 'AGENT_RECOVERY_COMMITTED'));
    assert.strictEqual((coldDO as any).recoveryReservations.get(dev1.deviceId).status, 'committed');

    await coldDO.webSocketMessage(wsRec2 as any, JSON.stringify({
      type: 'TASK_CLAIM_POLL', deviceId: dev1.deviceId, supportedCapabilities: ['local:read_file']
    }));
    assert.ok(wsRec2.sentMessages.some(m => m.type === 'TASK_ASSIGNED' && m.task.taskId === queuedTask.taskId));
  });

  // 2. DO Cold Start with stale / historical failed / cancelled mutations + WS2 non-dispatched cancelled exclusion + Admin Reconciliation
  await test('DO Cold Start preserves stale/interrupted/dispatched-cancelled quarantine; WS2 queued-cancelled allowed; Admin ack unblocks', async () => {
    const { gateway, env, sql, kv, webSockets } = createDOEnv();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager;
    const store = (gateway as any).taskStore;

    const ws1 = auth.registerDevice('WS1', 'windows', ['local:read', 'local:write', 'local:write_file'], 'ws1');
    const ws2 = auth.registerDevice('WS2', 'windows', ['local:read', 'local:write', 'local:write_file'], 'ws2');
    const ws3 = auth.registerDevice('WS3', 'windows', ['local:read', 'local:write', 'local:write_file'], 'ws3');
    await (gateway as any).storage.saveDevice(ws1.record);
    await (gateway as any).storage.saveDevice(ws2.record);
    await (gateway as any).storage.saveDevice(ws3.record);

    // WS2 has 1 cancelled side-effect task with NO startedAt, NO activeAttemptId, attempts=[] (matches real production WS2!)
    const ws2QueuedCancel = store.createTask({
      backend: 'local', capability: 'local:write_file', targetDeviceId: ws2.deviceId, payload: { path: 'ws2.txt', content: 'x' }
    });
    store.cancelTask(ws2QueuedCancel.taskId, 'Cancelled before dispatch');
    assert.strictEqual(ws2QueuedCancel.startedAt, undefined);
    assert.strictEqual(ws2QueuedCancel.attempts?.length, 0);

    // WS3 has a cancelled side-effect task AFTER dispatch/start -> MUST BE BLOCKED!
    const ws3DispatchedCancel = store.createTask({
      backend: 'local', capability: 'local:write_file', targetDeviceId: ws3.deviceId, payload: { path: 'ws3.txt', content: 'z' }
    });
    store.claimTaskById(ws3DispatchedCancel.taskId, ws3.deviceId, 1, 'sess-3');
    store.startTask(ws3DispatchedCancel.taskId, ws3.deviceId, 'sess-3');
    store.cancelTask(ws3DispatchedCancel.taskId, 'Cancelled mid-flight');

    // WS1 has a stale mutating task
    const ws1Mut = store.createTask({
      backend: 'local', capability: 'local:write_file', targetDeviceId: ws1.deviceId, payload: { path: 'ws1.txt', content: 'y' }
    });
    store.claimTaskById(ws1Mut.taskId, ws1.deviceId, 1, 'old-sess');
    store.startTask(ws1Mut.taskId, ws1.deviceId, 'old-sess');
    ws1Mut.lease!.leaseExpiresAt = Date.now() - 5000;
    store.recoverStaleTasks();
    assert.strictEqual(store.getTask(ws1Mut.taskId)?.status, 'stale');
    const ws1AttemptId = store.getTask(ws1Mut.taskId)?.attempts?.[0]?.id;
    assert.ok(ws1AttemptId);

    // Cold-start DO (listTasks() only hydrates active tasks, NOT stale or cancelled!)
    const { gateway: coldDO } = createDOEnv(sql, kv, webSockets);
    await (coldDO as any).ready;
    assert.strictEqual((coldDO as any).taskStore.tasks.has(ws1Mut.taskId), false, 'Lazy hydration should not preload stale row');
    assert.strictEqual((coldDO as any).taskStore.tasks.has(ws2QueuedCancel.taskId), false, 'Lazy hydration should not preload cancelled row');

    // WS2 MUST NOT be blocked by its empty-attempts cancelled task!
    const ws2Preflight = await coldDO.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ws2.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: ws2.deviceId, previousInstanceId: hex32('ws2-prev'), newInstanceId: hex32('ws2-new'),
        previousBootFingerprint: hex64('ws2-b1'), currentBootFingerprint: hex64('ws2-b2'), nonce: 'ws2-nonce-12345678'
      })
    }));
    assert.strictEqual(ws2Preflight.status, 200);

    // WS3 MUST BE BLOCKED because its cancelled mutation had dispatch/execution evidence!
    const ws3Preflight = await coldDO.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ws3.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: ws3.deviceId, previousInstanceId: hex32('ws3-prev'), newInstanceId: hex32('ws3-new'),
        previousBootFingerprint: hex64('ws3-b1'), currentBootFingerprint: hex64('ws3-b2'), nonce: 'ws3-nonce-12345678'
      })
    }));
    assert.strictEqual(ws3Preflight.status, 409);
    assert.strictEqual(((await ws3Preflight.json()) as any).reason, 'UNRESOLVED_MUTATION_AUDIT_REQUIRED');

    // WS1 MUST BE BLOCKED even after DO cold start!
    const ws1Preflight = await coldDO.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ws1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: ws1.deviceId, previousInstanceId: hex32('ws1-prev'), newInstanceId: hex32('ws1-new'),
        previousBootFingerprint: hex64('ws1-b1'), currentBootFingerprint: hex64('ws1-b2'), nonce: 'ws1-nonce-12345678'
      })
    }));
    assert.strictEqual(ws1Preflight.status, 409);
    const ws1Body: any = await ws1Preflight.json();
    assert.strictEqual(ws1Body.reason, 'UNRESOLVED_MUTATION_AUDIT_REQUIRED');
    assert.deepStrictEqual(ws1Body.blockingTaskIds, [ws1Mut.taskId]);

    // WS1 cannot bypass via ticketless fresh AGENT_REGISTER either
    const wsBypass = new TestMockWebSocket();
    webSockets.push(wsBypass);
    await coldDO.webSocketMessage(wsBypass as any, JSON.stringify({
      type: 'AGENT_REGISTER', deviceId: ws1.deviceId, token: ws1.token, capabilities: ['local:write_file']
    }));
    assert.strictEqual(wsBypass.closed, true);
    assert.ok(wsBypass.sentMessages.some(m => m.error?.includes('UNRESOLVED_MUTATION_AUDIT_REQUIRED')));

    // Admin reconciliation fails with AGENT_TOKEN or MASTER_SECRET or wrong attemptId
    const badAuthAck = await coldDO.fetch(new Request(`https://gw.test/api/admin/tasks/${ws1Mut.taskId}/acknowledge-stale`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ws1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: ws1.deviceId, attemptId: ws1AttemptId, operator: 'op', evidence: 'ok' })
    }));
    assert.strictEqual(badAuthAck.status, 401);

    const masterAuthAck = await coldDO.fetch(new Request(`https://gw.test/api/admin/tasks/${ws1Mut.taskId}/acknowledge-stale`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.MASTER_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: ws1.deviceId, attemptId: ws1AttemptId, operator: 'op', evidence: 'ok' })
    }));
    assert.strictEqual(masterAuthAck.status, 403);

    const wrongAttemptAck = await coldDO.fetch(new Request(`https://gw.test/api/admin/tasks/${ws1Mut.taskId}/acknowledge-stale`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: ws1.deviceId, attemptId: 'attempt-wrong', operator: 'op', evidence: 'verified' })
    }));
    assert.strictEqual(wrongAttemptAck.status, 400);

    // Valid exact Admin reconciliation
    const goodAck = await coldDO.fetch(new Request(`https://gw.test/api/admin/tasks/${ws1Mut.taskId}/acknowledge-stale`, {
      method: 'POST',
      headers: { 'X-Admin-Secret': env.ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: ws1.deviceId, attemptId: ws1AttemptId, operator: 'operator-h',
        evidence: { note: 'Verified disk unchanged', backupDir: 'reboot-recovery-test' }
      })
    }));
    assert.strictEqual(goodAck.status, 200);

    // Now WS1 preflight succeeds!
    const ws1Unblocked = await coldDO.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ws1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: ws1.deviceId, previousInstanceId: hex32('ws1-prev'), newInstanceId: hex32('ws1-new'),
        previousBootFingerprint: hex64('ws1-b1'), currentBootFingerprint: hex64('ws1-b2'), nonce: 'ws1-nonce-23456789'
      })
    }));
    assert.strictEqual(ws1Unblocked.status, 200);
  });

  // 3. Gateway Race Condition: concurrent preflight & competing registration serialized by DO device gate
  await test('DO concurrent preflight and competing registration race admits at most one winner', async () => {
    const { gateway, webSockets } = createDOEnv();
    await (gateway as any).ready;
    const auth = (gateway as any).authManager;
    const dev = auth.registerDevice('RaceDO', 'windows', ['local:read', 'local:read_file'], 'race-do-dev');
    await (gateway as any).storage.saveDevice(dev.record);

    const prevInst = hex32('r-prev');
    const prevBoot = hex64('rb-1');
    const curBoot = hex64('rb-2');

    const [p1, p2] = await Promise.all([
      gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${dev.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: dev.deviceId, previousInstanceId: prevInst, newInstanceId: hex32('r-new-1'), previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce: 'race-nonce-111111' })
      })),
      gateway.fetch(new Request('https://gw.test/api/agent/recovery/preflight', {
        method: 'POST',
        headers: { Authorization: `Bearer ${dev.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: dev.deviceId, previousInstanceId: prevInst, newInstanceId: hex32('r-new-2'), previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce: 'race-nonce-222222' })
      }))
    ]);
    const statuses = [p1.status, p2.status].sort();
    assert.deepStrictEqual(statuses, [200, 409], 'Exactly one concurrent preflight must win and the other get 409');

    const winnerBody: any = p1.status === 200 ? await p1.json() : await p2.json();
    const winnerInst = p1.status === 200 ? hex32('r-new-1') : hex32('r-new-2');

    // Race ticketed registration against unticketed registration simultaneously
    const wsTicket = new TestMockWebSocket();
    const wsNormal = new TestMockWebSocket();
    webSockets.push(wsTicket, wsNormal);

    await Promise.all([
      gateway.webSocketMessage(wsNormal as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId: dev.deviceId, token: dev.token, capabilities: ['local:read_file']
      })),
      gateway.webSocketMessage(wsTicket as any, JSON.stringify({
        type: 'AGENT_REGISTER', deviceId: dev.deviceId, token: dev.token, capabilities: ['local:read_file'],
        recoveryTicket: winnerBody.recoveryTicket, recoveryEpoch: winnerBody.recoveryEpoch, recoveryNonce: winnerBody.recoveryNonce,
        previousInstanceId: prevInst, newInstanceId: winnerInst, previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot
      }))
    ]);

    assert.strictEqual(wsNormal.closed, true, 'Unticketed registration must be fenced');
    assert.strictEqual(wsTicket.closed, false, 'Ticketed winner must be admitted');
    assert.ok(wsTicket.sentMessages.some(m => m.type === 'AGENT_REGISTERED' && m.recoveryCommitRequired === true));
  });

  // 4. Node GatewayServer parity (preflight + ticket fence + commit gate + stale quarantine + admin ack + normal Issue #29 reconnect)
  await test('Node GatewayServer parity with DO recovery authority & Issue #29 reconnect', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsu-issue31-node-gw-'));
    const port = 31500 + Math.floor(Math.random() * 1000);
    const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: tmpDir, masterSecret: 'node-gw-master-secret-32-chars!!' });
    let client: LocalAgentClient | undefined;
    try {
      await server.start();
      const dev = server.authManager.registerDevice('NodeParity', 'windows', ['local:read', 'local:write', 'local:read_file', 'local:write_file'], 'node-parity-dev');
      const adminClient = server.authManager.registerClient('Admin', ['admin']);

      const prevInst = hex32('n-prev');
      const newInst = hex32('n-new');
      const prevBoot = hex64('nb-1');
      const curBoot = hex64('nb-2');

      const pfResp = await fetch(`http://127.0.0.1:${port}/api/agent/recovery/preflight`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${dev.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: dev.deviceId, previousInstanceId: prevInst, newInstanceId: newInst,
          previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot, nonce: 'node-nonce-123456'
        })
      });
      assert.strictEqual(pfResp.status, 200);
      const pfData: any = await pfResp.json();
      assert.strictEqual(pfData.admitted, true);

      // Competing ticketless connection fenced
      const compWs = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
      const compErrors: string[] = [];
      await new Promise<void>((resolve) => {
        compWs.on('open', () => compWs.send(JSON.stringify({ type: 'AGENT_REGISTER', deviceId: dev.deviceId, token: dev.token })));
        compWs.on('message', d => { const m = JSON.parse(d.toString()); if (m.error) compErrors.push(m.error); });
        compWs.on('close', () => resolve());
      });
      assert.ok(compErrors.some(e => e.includes('RECOVERY_FENCED')));

      // Connect LocalAgentClient with near-expired ticket to verify automatic renewal + commit gate!
      const commitEvents: string[] = [];
      let renewCalls = 0;
      const tQueued = server.taskStore.createTask({
        backend: 'local', capability: 'local:read_file', targetDeviceId: dev.deviceId, payload: { filePath: 'package.json' }
      });

      client = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port}/ws/agent`,
        deviceId: dev.deviceId,
        token: dev.token,
        allowedWorkspaces: [path.resolve(__dirname, '../..')],
        pollIntervalMs: 50,
        heartbeatIntervalMs: 200,
        recoveryAuthorization: {
          recoveryTicket: pfData.recoveryTicket,
          recoveryEpoch: pfData.recoveryEpoch,
          recoveryNonce: pfData.recoveryNonce,
          expiresAt: Date.now() + 1000, // Triggers renewRecoveryTicket before WS open!
          previousInstanceId: prevInst,
          newInstanceId: newInst,
          previousBootFingerprint: prevBoot,
          currentBootFingerprint: curBoot
        },
        renewRecoveryTicket: async (epoch) => {
          renewCalls++;
          const rr = await fetch(`http://127.0.0.1:${port}/api/agent/recovery/preflight`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${dev.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              deviceId: dev.deviceId, previousInstanceId: prevInst, newInstanceId: newInst,
              previousBootFingerprint: prevBoot, currentBootFingerprint: curBoot,
              nonce: 'node-renew-123456', phase: 'renew', recoveryEpoch: epoch
            })
          });
          if (rr.status !== 200) return undefined;
          const d: any = await rr.json();
          return { recoveryTicket: d.recoveryTicket, recoveryEpoch: d.recoveryEpoch, recoveryNonce: d.recoveryNonce, expiresAt: d.expiresAt };
        },
        onRecoveryRegistered: async ({ sessionId, recoveryEpoch }) => {
          assert.strictEqual(server.taskStore.getTask(tQueued.taskId)?.status, 'queued', 'Task must not be claimed before local commit!');
          commitEvents.push(`${sessionId}:${recoveryEpoch}`);
          return true;
        }
      });
      client.start();

      const deadline = Date.now() + 15000;
      while (server.taskStore.getTask(tQueued.taskId)?.status !== 'succeeded' && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 50));
      }
      assert.strictEqual(renewCalls, 1);
      assert.strictEqual(commitEvents.length, 1);
      assert.strictEqual(server.taskStore.getTask(tQueued.taskId)?.status, 'succeeded');

      // Normal Issue #29 same-process WS reconnect still works cleanly after recovery committed!
      const priorSessionId = server.connectionManager.getAgent(dev.deviceId)?.sessionId;
      (client as any).ws.terminate();
      const recDeadline = Date.now() + 15000;
      while (Date.now() < recDeadline) {
        const cur = server.connectionManager.getAgent(dev.deviceId);
        if (cur && cur.sessionId !== priorSessionId && (client as any).registeredSocket) break;
        await new Promise(r => setTimeout(r, 50));
      }
      assert.notStrictEqual(server.connectionManager.getAgent(dev.deviceId)?.sessionId, priorSessionId);
      assert.strictEqual((client as any).policyRejectedNotified, false);

      // Admin stale mutation acknowledge parity on Node Gateway
      const mutTask = server.taskStore.createTask({
        backend: 'local', capability: 'local:write_file', targetDeviceId: dev.deviceId, payload: { path: 'x', content: 'y' }
      });
      server.taskStore.claimTaskById(mutTask.taskId, dev.deviceId, 1, 's-old');
      server.taskStore.startTask(mutTask.taskId, dev.deviceId, 's-old');
      mutTask.lease!.leaseExpiresAt = Date.now() - 1000;
      server.taskStore.recoverStaleTasks();
      const mutAttemptId = server.taskStore.getTask(mutTask.taskId)!.attempts![0].id;

      const ackResp = await fetch(`http://127.0.0.1:${port}/api/admin/tasks/${mutTask.taskId}/acknowledge-stale`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminClient.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: dev.deviceId, attemptId: mutAttemptId, operator: 'admin-node', evidence: 'checked' })
      });
      assert.strictEqual(ackResp.status, 200);
    } finally {
      await client?.stop();
      for (const a of server.connectionManager.getConnectedAgents()) {
        try { a.socket.terminate(); } catch {}
      }
      await server.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  return { passed, failed };
}

if (require.main === module) {
  runIssue31GatewayRecoveryTests().then(res => {
    console.log('Issue #31 Gateway Recovery Tests:', JSON.stringify(res));
    process.exit(res.failed > 0 ? 1 : 0);
  });
}
