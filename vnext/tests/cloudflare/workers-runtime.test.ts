import * as assert from 'assert';
import * as crypto from 'crypto';
import { uploadStagedArtifactBatch } from '../../src/local-agent/artifact-uploader';
import { ArtifactTransferRequest, ArtifactTransferAck } from '../../src/types/gateway';
import { CloudflareSqliteStorageAdapter, SqlStorage } from '../../src/cloudflare/sqlite-storage-adapter';
import { CloudflareR2ArtifactStorage, R2Bucket } from '../../src/cloudflare/r2-artifact-storage';
import { CloudflareKaggleHttpClient } from '../../src/kaggle/http-client';
import { GatewayDurableObject } from '../../src/cloudflare/gateway-durable-object';
import { AuthManager } from '../../src/security/auth-manager';
import { KillSwitch } from '../../src/security/kill-switch';

class MockSqlStorage implements SqlStorage {
  private tables: Map<string, Map<string, any>> = new Map();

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
      sha256: row[5], mimeType: row[6], preview: row[7], createdAt: row[8]
    };
  }

  exec(query: string, ...params: any[]): { toArray(): any[]; one(): any; raw(): any } {
    const q = query.trim().toUpperCase();

    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX') || q.startsWith('ALTER TABLE')) {
      const match = query.match(/CREATE TABLE IF NOT EXISTS\s+([a-zA-Z0-9_]+)/i);
      if (match && !this.tables.has(match[1])) this.tables.set(match[1], new Map());
      return { toArray: () => [], one: () => null, raw: () => [] };
    }

    if (q.startsWith('INSERT') || q.startsWith('INSERT OR REPLACE')) {
      const match = query.match(/INTO\s+([a-zA-Z0-9_]+)/i);
      if (match) {
        const tableName = match[1];
        if (!this.tables.has(tableName)) this.tables.set(tableName, new Map());
        this.tables.get(tableName)!.set(String(params[0]), params);
      }
      return { toArray: () => [], one: () => null, raw: () => [] };
    }

    if (q.startsWith('DELETE')) {
      const match = query.match(/FROM\s+([a-zA-Z0-9_]+)/i);
      if (match) this.tables.get(match[1])?.delete(String(params[0]));
      return { toArray: () => [], one: () => null, raw: () => [] };
    }

    if (q.startsWith('UPDATE')) {
      const match = query.match(/UPDATE\s+([a-zA-Z0-9_]+)/i);
      if (match && match[1] === 'devices') {
        const table = this.tables.get('devices');
        if (table) {
          if (query.includes('lastHeartbeatAt')) {
            const [hb, devId] = params;
            const row = table.get(String(devId));
            if (row) {
              row[7] = Math.max(Number(row[7]) || 0, Number(hb));
            }
          } else if (query.includes('lastConnectedAt')) {
            const [status, connAt, devId] = params;
            const row = table.get(String(devId));
            if (row) {
              row[3] = status;
              row[6] = connAt;
            }
          } else if (query.includes('status')) {
            const [status, devId] = params;
            const row = table.get(String(devId));
            if (row) {
              row[3] = status;
            }
          }
        }
      }
      return { toArray: () => [], one: () => null, raw: () => [] };
    }

    if (q.startsWith('SELECT')) {
      const match = query.match(/FROM\s+([a-zA-Z0-9_]+)/i);
      if (!match) return { toArray: () => [], one: () => null, raw: () => [] };
      const tableName = match[1];
      const table = this.tables.get(tableName) || new Map();
      const allRows = Array.from(table.values());
      let selected = allRows;

      if (tableName === 'tasks') {
        if (/WHERE\s+TASKID\s*=\s*\?/i.test(query)) selected = allRows.filter(r => String(r[0]) === String(params[0]));
        const mapped = selected.map(r => this.mapTask(r));
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => selected[0] || null };
      }

      if (tableName === 'artifacts') {
        if (/WHERE\s+ID\s*=\s*\?/i.test(query)) selected = allRows.filter(r => String(r[0]) === String(params[0]));
        if (/WHERE\s+TASKID\s*=\s*\?/i.test(query)) selected = allRows.filter(r => String(r[1]) === String(params[0]));
        const mapped = selected.map(r => this.mapArtifact(r));
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => selected[0] || null };
      }

      if (tableName === 'kill_switch_state') {
        const row = table.get(String(params[0])) || allRows[0];
        const mapped = row ? [{ id: row[0], stateJson: row[1], updatedAt: row[2] }] : [];
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
      }

      if (tableName === 'r2_usage_accounting') {
        const row = table.get(String(params[0])) || allRows[0];
        const mapped = row ? [{ id: row[0], monthKey: row[1], storedBytes: row[2], objectCount: row[3], classAOperations: row[4], classBOperations: row[5], updatedAt: row[6] }] : [];
        return { toArray: () => mapped, one: () => mapped[0] || null, raw: () => mapped[0] || null };
      }

      if (q.includes('WHERE') && params.length > 0) {
        const row = table.get(String(params[0]));
        selected = row ? [row] : [];
      }
      return { toArray: () => selected, one: () => selected[0] || null, raw: () => selected[0] || null };
    }

    return { toArray: () => [], one: () => null, raw: () => null };
  }
}

class MockR2Bucket implements R2Bucket {
  public objects: Map<string, Uint8Array> = new Map();

  async put(key: string, value: any): Promise<any> {
    const buf = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
    this.objects.set(key, buf);
    return { key, size: buf.byteLength };
  }

  async get(key: string): Promise<any> {
    const data = this.objects.get(key);
    if (!data) return null;
    return { arrayBuffer: async () => data.buffer };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

export async function runWorkersRuntimeTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const mockSql = new MockSqlStorage();
    const storage = new CloudflareSqliteStorageAdapter(mockSql);

    const task = {
      taskId: 'task-workers-01',
      backend: 'kaggle' as const,
      capability: 'kaggle:run',
      requiredScope: 'kaggle:submit',
      status: 'queued' as const,
      priority: 10,
      payload: { kernelSlug: 'test-do-task' },
      retryPolicy: { maxRetries: 3, retryCount: 0, backoffMs: 1000, requeueOnStale: true },
      artifacts: [],
      logs: [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    await storage.saveTask(task);
    const reloaded = await storage.getTask('task-workers-01');
    assert.strictEqual(reloaded?.taskId, 'task-workers-01');
    assert.strictEqual(reloaded?.capability, 'kaggle:run');
    passed++;

    const mockR2 = new MockR2Bucket();
    const r2Storage = new CloudflareR2ArtifactStorage(mockR2);

    const smallArt = await r2Storage.saveArtifact('task-1', 'small.log', 'Log line 1\nLog line 2', 'log');
    assert.strictEqual(smallArt.metadata.name, 'small.log');
    assert.strictEqual(smallArt.metadata.preview, 'Log line 1\nLog line 2');
    assert.strictEqual(smallArt.r2Key, undefined, 'Small artifact should not use R2');
    passed++;

    const bigContent = new Uint8Array(300 * 1024);
    const bigArt = await r2Storage.saveArtifact('task-1', 'weights.pt', bigContent, 'binary');
    assert.ok(bigArt.r2Key, 'Large artifact must be stored in R2');
    assert.strictEqual(mockR2.objects.has(bigArt.r2Key!), true);
    passed++;

    const kaggleClient = new CloudflareKaggleHttpClient({ isMockMode: true });
    assert.strictEqual(kaggleClient.getUsername(), 'kaggle_user');
    const pushRes = await kaggleClient.pushKernel({ kernelSlug: 'test-http-push', code: 'print(1)' });
    assert.strictEqual(pushRes.success, true);
    assert.ok(pushRes.kernelUrl.includes('test-http-push'));
    const statusRes = await kaggleClient.getKernelStatus('test-http-push');
    assert.strictEqual(statusRes.status, 'complete');
    const outputRes = await kaggleClient.downloadKernelOutput('test-http-push');
    assert.strictEqual(outputRes.success, true);
    assert.strictEqual(outputRes.files.length, 2);
    passed++;

    const testMasterSecret = 'test-workers-secret-32-bytes-minimum-1234567890';
    const testAdminSecret = 'test-dedicated-admin-secret-5678901234567890';
    const authManager = new AuthManager(testMasterSecret);
    const { token: clientToken } = authManager.generateToken('cf-client', 'client', ['mcp:access', 'tasks:submit', 'tasks:read', 'kaggle:submit', 'kaggle:read', 'local:read', 'local:test']);
    const kv = new Map<string, any>();
    let alarmAt: number | null = null;

    const createMockCtx = () => ({
      storage: {
        sql: mockSql,
        get: async (key: string) => kv.get(key),
        put: async (keyOrEntries: string | Record<string, any>, value?: any) => {
          if (typeof keyOrEntries === 'string') {
            kv.set(keyOrEntries, structuredClone(value));
          } else if (keyOrEntries && typeof keyOrEntries === 'object') {
            for (const [k, v] of Object.entries(keyOrEntries)) kv.set(k, structuredClone(v));
          } else {
            throw new TypeError('Invalid DurableObjectStorage.put arguments');
          }
        },
        setAlarm: async (when: number) => { alarmAt = when; },
        deleteAlarm: async () => { alarmAt = null; }
      },
      getWebSockets: () => [],
      acceptWebSocket: () => {},
      blockConcurrencyWhile: async (fn: () => Promise<void>) => { await fn(); }
    });

    const durableEnv = {
      GATEWAY_DO: {},
      ARTIFACTS_R2: mockR2,
      MASTER_SECRET: testMasterSecret,
      ADMIN_SECRET: testAdminSecret
      // No Kaggle credentials: CloudflareKaggleHttpClient intentionally runs in mock mode.
    };

    const durableObject = new GatewayDurableObject(createMockCtx(), durableEnv);

    const healthReq = new Request('https://gateway.workers.dev/health');
    const healthRes = await durableObject.fetch(healthReq);
    assert.strictEqual(healthRes.status, 200);
    const healthBody = await healthRes.json() as any;
    assert.strictEqual(healthBody.ok, true);
    assert.strictEqual(healthBody.runtime, undefined);
    passed++;

    const adminReq = new Request('https://gateway.workers.dev/admin/health', {
      headers: { 'X-Admin-Secret': testAdminSecret }
    });
    const adminRes = await durableObject.fetch(adminReq);
    assert.strictEqual(adminRes.status, 200);
    const adminBody = await adminRes.json() as any;
    assert.strictEqual(adminBody.runtime, 'cloudflare-durable-objects-sqlite');
    assert.strictEqual(adminBody.r2Available, true);
    passed++;

    const mcpReq = new Request('https://gateway.workers.dev/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${clientToken}` },
      body: JSON.stringify({ method: 'tools/list' })
    });
    const mcpRes = await durableObject.fetch(mcpReq);
    assert.strictEqual(mcpRes.status, 200);
    const mcpBody = await mcpRes.json() as any;
    assert.ok(mcpBody.result.tools.length >= 8);
    passed++;

    // 5. Durable Kaggle polling survives a Durable Object instance replacement.
    const runReq = new Request('https://gateway.workers.dev/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${clientToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 41, method: 'tools/call',
        params: { name: 'kaggle_run', arguments: { kernelSlug: 'durable-alarm-smoke', code: 'print("durable")' } }
      })
    });
    const runRes = await durableObject.fetch(runReq);
    assert.strictEqual(runRes.status, 200);
    const runBody = await runRes.json() as any;
    const runResult = JSON.parse(runBody.result.content[0].text);
    assert.ok(runResult.taskId);
    assert.ok(alarmAt, 'Kaggle submission must arm a Durable Object alarm');

    const pollKey = 'devspace:kaggle-polls:v1';
    const pending = kv.get(pollKey);
    assert.ok(pending?.[runResult.taskId], 'Pending Kaggle poll must be persisted in Durable Object storage');
    pending[runResult.taskId].dueAt = Date.now() - 1;
    kv.set(pollKey, pending);

    // Simulate eviction/restart: a fresh instance hydrates the task from SQLite and
    // consumes the same durable alarm/poll record.
    const replacement = new GatewayDurableObject(createMockCtx(), durableEnv);
    await replacement.alarm();

    const statusReq = new Request('https://gateway.workers.dev/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${clientToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 42, method: 'tools/call',
        params: { name: 'kaggle_status', arguments: { taskId: runResult.taskId } }
      })
    });
    const statusAfterAlarm = await replacement.fetch(statusReq);
    assert.strictEqual(statusAfterAlarm.status, 200);
    const statusBody = await statusAfterAlarm.json() as any;
    const statusResultAfterAlarm = JSON.parse(statusBody.result.content[0].text);
    assert.strictEqual(statusResultAfterAlarm.status, 'succeeded');
    assert.strictEqual(kv.get(pollKey)?.[runResult.taskId], undefined, 'Terminal Kaggle task must be removed from pending alarm state');
    passed++;

    // 6. Durable Kill Switch survives DO instance replacement / restart
    await (durableObject as any).killSwitch.triggerGlobalEmergencyStop('Production incident simulation');
    assert.strictEqual((durableObject as any).killSwitch.getState().globalEmergencyStop, true);

    const deniedSubmitReq = new Request('https://gateway.workers.dev/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${clientToken}` },
      body: JSON.stringify({
        backend: 'kaggle',
        capability: 'kaggle:run',
        payload: { kernelSlug: 'blocked-by-ks' }
      })
    });
    const deniedSubmitRes = await durableObject.fetch(deniedSubmitReq);
    assert.strictEqual(deniedSubmitRes.status, 400);
    const deniedBody = await deniedSubmitRes.json() as any;
    assert.ok(deniedBody.error.includes('EMERGENCY_DENY_ALL'), 'Submission must be blocked when emergency stop is active');

    // Recreate DO instance (simulate restart) and verify emergency stop is hydrated
    const restartedDo = new GatewayDurableObject(createMockCtx(), durableEnv);
    await (restartedDo as any).ready;
    assert.strictEqual((restartedDo as any).killSwitch.getState().globalEmergencyStop, true, 'Emergency stop state must persist across restarts');

    const deniedSubmitReq2 = new Request('https://gateway.workers.dev/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${clientToken}` },
      body: JSON.stringify({
        backend: 'kaggle',
        capability: 'kaggle:run',
        payload: { kernelSlug: 'blocked-by-ks' }
      })
    });
    const deniedAfterRestartRes = await restartedDo.fetch(deniedSubmitReq2);
    assert.strictEqual(deniedAfterRestartRes.status, 400);

    // Test device and client revocation across restart
    await (restartedDo as any).killSwitch.resetGlobalEmergencyStop();
    await (restartedDo as any).killSwitch.revokeDevice('rogue-device-01', 'Security audit failure');
    await (restartedDo as any).killSwitch.revokeClient('compromised-client-02', 'Leaked token');

    const restartedDo2 = new GatewayDurableObject(createMockCtx(), durableEnv);
    await (restartedDo2 as any).ready;
    assert.strictEqual((restartedDo2 as any).killSwitch.getState().globalEmergencyStop, false);
    assert.strictEqual((restartedDo2 as any).killSwitch.isDeviceRevoked('rogue-device-01'), true, 'Revoked device must persist across restarts');
    assert.strictEqual((restartedDo2 as any).killSwitch.isClientRevoked('compromised-client-02'), true, 'Revoked client must persist across restarts');
    passed++;

    // 7. Sanitized HTTP 500 Responses: never leaks internal errors/secrets in response body
    const fakeSecret = 'SUPER_SECRET_INTERNAL_VALUE_DO_NOT_LEAK';
    const origMethod = (durableObject as any).taskRouter.routeTaskSubmit;
    (durableObject as any).taskRouter.routeTaskSubmit = async () => {
      throw new Error(`Database connection failed: user=admin secret=${fakeSecret} path=/var/internal/secrets`);
    };

    const crashReq = new Request('https://gateway.workers.dev/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${clientToken}` },
      body: JSON.stringify({ backend: 'kaggle', capability: 'kaggle:run', payload: {} })
    });
    const crashRes = await durableObject.fetch(crashReq);
    (durableObject as any).taskRouter.routeTaskSubmit = origMethod; // restore

    assert.strictEqual(crashRes.status, 500);
    const crashJson = await crashRes.json() as any;
    assert.strictEqual(crashJson.error, 'INTERNAL_ERROR');
    assert.strictEqual(crashJson.message, undefined, 'Internal exception message must NOT be in HTTP response');
    const fullResponseText = JSON.stringify(crashJson);
    assert.ok(!fullResponseText.includes(fakeSecret), 'Secret must NEVER be present in HTTP 500 response body');
    passed++;

    // 8. Strict Admin Secret Isolation & Permission Boundaries
    // (a) X-Admin-Secret: MASTER_SECRET -> rejected (403 Forbidden)
    const masterAsAdminReq = new Request('https://gateway.workers.dev/admin/kill-switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': testMasterSecret },
      body: JSON.stringify({ action: 'EMERGENCY_STOP' })
    });
    const masterAsAdminRes = await durableObject.fetch(masterAsAdminReq);
    assert.strictEqual(masterAsAdminRes.status, 403, 'MASTER_SECRET must NOT work as X-Admin-Secret');

    // (b) Authorization: Bearer MASTER_SECRET -> rejected (401/403)
    const masterBearerReq = new Request('https://gateway.workers.dev/admin/kill-switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${testMasterSecret}` },
      body: JSON.stringify({ action: 'EMERGENCY_STOP' })
    });
    const masterBearerRes = await durableObject.fetch(masterBearerReq);
    assert.ok(masterBearerRes.status === 401 || masterBearerRes.status === 403, 'MASTER_SECRET must NOT work as Bearer admin');

    // (c) Normal ChatGPT OAuth token calling /admin/kill-switch -> rejected (401/403)
    const normalKsReq = new Request('https://gateway.workers.dev/admin/kill-switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${clientToken}` },
      body: JSON.stringify({ action: 'EMERGENCY_STOP' })
    });
    const normalKsRes = await durableObject.fetch(normalKsReq);
    assert.ok(normalKsRes.status === 401 || normalKsRes.status === 403, 'Normal ChatGPT OAuth token must be rejected from admin kill switch');

    // (d) ADMIN_SECRET presented to /mcp -> rejected (401)
    const adminOnMcpReq = new Request('https://gateway.workers.dev/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${testAdminSecret}` },
      body: JSON.stringify({ method: 'tools/list' })
    });
    const adminOnMcpRes = await durableObject.fetch(adminOnMcpReq);
    assert.strictEqual(adminOnMcpRes.status, 401, 'ADMIN_SECRET must NOT work as universal token on /mcp');

    // (e) Correct ADMIN_SECRET on /admin/kill-switch -> allowed (200)
    const adminKsReq = new Request('https://gateway.workers.dev/admin/kill-switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': testAdminSecret },
      body: JSON.stringify({ action: 'EMERGENCY_STOP', reason: 'Admin unit test' })
    });
    const adminKsRes = await durableObject.fetch(adminKsReq);
    assert.strictEqual(adminKsRes.status, 200, 'Independent ADMIN_SECRET must be allowed on Kill Switch');
    const adminKsJson = await adminKsRes.json() as any;
    assert.strictEqual(adminKsJson.ok, true);

    // Clear stop with ADMIN_SECRET
    const clearKsReq = new Request('https://gateway.workers.dev/admin/kill-switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': testAdminSecret },
      body: JSON.stringify({ action: 'CLEAR_STOP' })
    });
    const clearKsRes = await durableObject.fetch(clearKsReq);
    assert.strictEqual(clearKsRes.status, 200);
    passed++;

    // Opted-in DO message handler with real SQLite, guarded fake R2, and cold-start receipt replay.
    if (Number(process.versions.node.split('.')[0]) >= 22) {
      const { DatabaseSync }=require('node:sqlite');
      const db=new DatabaseSync(':memory:');
      const sqlite={exec(query:string,...params:any[]){
        let rows:any[]=[];
        if(params.length===0 && /^(CREATE|ALTER)/i.test(query.trim()))db.exec(query);
        else rows=db.prepare(query).all(...params);
        return {toArray:()=>rows,one:()=>rows[0],raw:()=>rows};
      }};
      const authority=new Map<string,any>(), sent:any[]=[];
      let attachment:any;
      const sock={readyState:1,serializeAttachment(value:any){attachment=structuredClone(value);},
        deserializeAttachment(){return attachment?structuredClone(attachment):null;},
        send(value:string){sent.push(JSON.parse(value));},close(){this.readyState=3;}};
      let gitAttachment:any;
      const gitSock={readyState:1,serializeAttachment(value:any){gitAttachment=structuredClone(value);},
        deserializeAttachment(){return gitAttachment?structuredClone(gitAttachment):null;},
        send(value:string){sent.push(JSON.parse(value));},close(){this.readyState=3;}};
      const context=()=>({storage:{sql:sqlite,get:async(key:string)=>authority.get(key),
        put:async(keyOrEntries:string|Record<string,any>,value?:any)=>{if(typeof keyOrEntries==='string'){authority.set(keyOrEntries,structuredClone(value));}else if(keyOrEntries&&typeof keyOrEntries==='object'){for(const[k,v]of Object.entries(keyOrEntries))authority.set(k,structuredClone(v));}},
        setAlarm:async()=>{},deleteAlarm:async()=>{}},getWebSockets:()=>[sock,gitSock],
        blockConcurrencyWhile:async(fn:()=>Promise<void>)=>{await fn();}});
      const bucket=new MockR2Bucket();
      const environment={GATEWAY_DO:{},MASTER_SECRET:testMasterSecret,ARTIFACTS_R2:bucket,STAGED_ARTIFACT_TRANSFER_ENABLED:'true',STAGED_TOOLCHAIN_RULES_JSON:JSON.stringify([{actorId:'artifact-do-client',targetDeviceId:'artifact-do-fixture',projectId:'fixture',profileId:'npm_build',approvedArtifacts:['result.bin']}]),STAGED_GIT_WRITE_RULES_JSON:JSON.stringify([{actorId:'git-do-client',targetDeviceId:'git-do-writer',projectId:'fixture',branches:['feat/fixture'],paths:['result.txt'],operations:['git_branch_create','git_stage']}])};
      try {
        let target=new GatewayDurableObject(context(),environment);
        await (target as any).ready;
        const deviceId='artifact-do-fixture', policyRevision='c'.repeat(32);
        const token=(target as any).authManager.registerDevice('Artifact DO Fixture','windows',['local:execute:build'],deviceId).token;
        const call=async(value:any)=>{
          sent.length=0;
          await target.webSocketMessage(sock as any,JSON.stringify(value));
          return sent[sent.length-1];
        };
        const registration=await call({type:'AGENT_REGISTER',messageId:'register',timestamp:Date.now(),deviceId,name:'fixture',
          platform:'windows',capabilities:['local:build_project'],token,supportsAttemptFencing:true,
          supportsArtifactTransfer:true,executionPolicyRevision:policyRevision});
        assert.equal(registration.type,'AGENT_REGISTERED');
        assert.equal(registration.supportsArtifactTransfer,true);
        const actorId='artifact-do-client';
        const authToken=(target as any).authManager.generateToken(actorId,'client',['mcp:access','tasks:submit','tasks:read','local:execute:build']).token;
        const mcp=async(name:string,args:any,bearer=authToken)=>{
          const response=await target.fetch(new Request('https://gateway.workers.dev/mcp',{method:'POST',
            headers:{'Content-Type':'application/json',Authorization:'Bearer '+bearer},
            body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}));
          return await response.json() as any;
        };
        const input={targetDeviceId:deviceId,clientRequestId:'do-build-1',projectId:'fixture',profileId:'npm_build'};
        const adminToken=(target as any).authManager.generateToken(actorId,'client',['admin']).token;
        assert.match(JSON.stringify(await mcp('local_staged_toolchain',input,adminToken)),/AUTH_FORBIDDEN/);
        const admission=JSON.parse((await mcp('local_staged_toolchain',input)).result.content[0].text);
        assert.equal(admission.isReplay,false);
        const task=(target as any).taskStore.getTask(admission.taskId);
        assert.deepStrictEqual(task.metadata.artifactTransfer.approved,['result.bin']);
        assert.equal(JSON.parse((await mcp('local_staged_toolchain',input)).result.content[0].text).isReplay,true);
        console.log('STAGED_TOOLCHAIN_MCP_DO_ADMISSION PASS');
        const assignment=await call({type:'TASK_CLAIM_POLL',messageId:'poll',timestamp:Date.now(),deviceId,
          supportedCapabilities:['local:build_project'],executionPolicyRevision:policyRevision});
        assert.equal(assignment.type,'TASK_ASSIGNED');
        const claimed=assignment.task, common={taskId:claimed.taskId,attemptId:claimed.activeAttemptId};
        await call({type:'TASK_ACK',messageId:'ack',timestamp:Date.now(),deviceId,...common});
        await call({type:'TASK_PROGRESS',messageId:'progress',timestamp:Date.now(),deviceId,stage:'RUNNING',...common});
        const early=await call({type:'TASK_COMPLETE',messageId:'early',timestamp:Date.now(),deviceId,...common,result:{}});
        assert.equal(early.error,'TASK_COMPLETION_DENIED');
        const bytes=Buffer.alloc(65537,23);
        const batch={batchId:'batch-'+'d'.repeat(32),files:[{name:'result.bin',sizeBytes:bytes.length,
          sha256:crypto.createHash('sha256').update(bytes).digest('hex'),bytes}]};
        let finish:ArtifactTransferRequest;
        const done=await uploadStagedArtifactBatch(claimed,batch,async request=>{
          if(request.type==='ARTIFACT_FINISH')finish=request;
          const ack=await call(request) as ArtifactTransferAck;
          if(request.type==='ARTIFACT_CHUNK'&&request.chunkIndex===0){
            // Hibernation retains authenticated attachment and durable session authority.
            target=new GatewayDurableObject(context(),environment);
            await (target as any).ready;
            const retry=await call(request);
            assert.deepStrictEqual(retry,ack);
          }
          return ack;
        },()=>sock.readyState===1);
        assert.equal((target as any).taskStore.getTask(claimed.taskId).status,'succeeded');
        assert.equal(bucket.objects.size,1);
        const meta=(target as any).artifactStore.getArtifactMetadata(done.artifactIds![0]);
        assert.deepStrictEqual(Buffer.from(await (target as any).r2Storage.getArtifact(meta)),bytes);
        target=new GatewayDurableObject(context(),environment);
        await (target as any).ready;
        const replay=await call(finish!);
        assert.equal(replay.ok,true);assert.deepStrictEqual(replay.artifactIds,done.artifactIds);
        assert.equal(bucket.objects.size,1);
        console.log('STAGED_ARTIFACT_DO_SQLITE_WIRE PASS');
        const gitDeviceId='git-do-writer',gitRevision='e'.repeat(32);
        const writerToken=(target as any).authManager.generateToken(gitDeviceId,'device',['device:connect','local:git:write']).token;
        const gitClient=(target as any).authManager.generateToken('git-do-client','client',['mcp:access','tasks:submit','tasks:read','local:git:write']).token;
        const gitCall=async(value:any)=>{
          sent.length=0;
          await target.webSocketMessage(gitSock as any,JSON.stringify(value));
          return sent[sent.length-1];
        };
        const gitReg=await gitCall({type:'AGENT_REGISTER',messageId:'git-register',timestamp:Date.now(),deviceId:gitDeviceId,
          name:'fixture',platform:'windows',capabilities:['local:git_write'],token:writerToken,
          supportsAttemptFencing:true,supportsGitWrite:true,executionPolicyRevision:gitRevision});
        assert.equal(gitReg.supportsGitWrite,true);
        const intent={projectId:'fixture',operation:'git_branch_create',expectedBranch:'main',expectedHead:'a'.repeat(40),branch:'feat/fixture'};
        const request={targetDeviceId:gitDeviceId,clientRequestId:'git-1',intent};
        assert.match(JSON.stringify(await mcp('local_git_write',request,authToken)),/AUTH_FORBIDDEN/);
        assert.match(JSON.stringify(await mcp('local_git_write',{...request,intent:{...intent,branch:'feat/other'}},gitClient)),/POLICY_DENIED/);
        assert.match(JSON.stringify(await mcp('local_git_write',{...request,intent:{...intent,force:true}},gitClient)),/FIELDS/);
        const gitSubmission=JSON.parse((await mcp('local_git_write',request,gitClient)).result.content[0].text);
        assert.equal(gitSubmission.isReplay,false);
        assert.match(JSON.stringify(await mcp('local_git_write',{...request,clientRequestId:'git-2'},gitClient)),/RECONCILIATION_REQUIRED/);
        const gitAssigned=await gitCall({type:'TASK_CLAIM_POLL',messageId:'git-poll',timestamp:Date.now(),deviceId:gitDeviceId,
          supportedCapabilities:['local:git_write'],executionPolicyRevision:gitRevision});
        assert.equal(gitAssigned.type,'TASK_ASSIGNED');
        const gitTask=gitAssigned.task, gitCommon={taskId:gitTask.taskId,attemptId:gitTask.activeAttemptId};
        await gitCall({type:'TASK_ACK',messageId:'git-ack',timestamp:Date.now(),deviceId:gitDeviceId,...gitCommon});
        await gitCall({type:'TASK_PROGRESS',messageId:'git-running',timestamp:Date.now(),deviceId:gitDeviceId,stage:'RUNNING',...gitCommon});
        const result={projectId:'fixture',operation:intent.operation,branch:intent.branch,head:intent.expectedHead};
        assert.equal((await gitCall({type:'TASK_COMPLETE',messageId:'git-early',timestamp:Date.now(),deviceId:gitDeviceId,result,...gitCommon})).error,'TASK_COMPLETION_DENIED');
        const gitComplete={type:'GIT_WRITE_COMPLETE',messageId:'git-complete',...gitCommon,result};
        assert.equal((await gitCall({...gitComplete,attemptId:'other'})).ok,false);
        assert.equal((await gitCall({...gitComplete,result:{...result,head:'b'.repeat(40)}})).ok,false);
        const gitAck=await gitCall(gitComplete);
        assert.equal(gitAck.ok,true);
        target=new GatewayDurableObject(context(),environment);
        await (target as any).ready;
        assert.deepStrictEqual(await gitCall(gitComplete),gitAck);
        assert.equal(JSON.parse((await mcp('local_git_write',request,gitClient)).result.content[0].text).isReplay,true);
        console.log('STAGED_GIT_WRITE_DO_RECEIPT_REPLAY PASS');
        passed++;
      } finally { db.close(); }
    }

    // 9. Fail-Closed Hydration & Persistence Failure Tests
    // (a) Hydration storage failure -> fails closed
    const brokenStorageAdapter = {
      getKillSwitchState: async () => { throw new Error('Simulated SQLite disk corruption'); },
      saveKillSwitchState: async () => {}
    };
    const failClosedKs = new KillSwitch(brokenStorageAdapter);
    await failClosedKs.hydrate();
    assert.strictEqual(failClosedKs.getState().globalEmergencyStop, true, 'Kill switch must fail closed if hydration fails');
    assert.strictEqual(failClosedKs.isExecutionAllowed('local').allowed, false);
    assert.strictEqual(failClosedKs.isExecutionAllowed('kaggle').allowed, false);

    // (b) Mutation persistence failure -> throws and does not report success
    const failingSaveStorage = {
      getKillSwitchState: async () => undefined,
      saveKillSwitchState: async () => { throw new Error('Simulated SQLite write error'); }
    };
    const failingSaveKs = new KillSwitch(failingSaveStorage);
    let threw = false;
    try {
      await failingSaveKs.resetGlobalEmergencyStop();
    } catch {
      threw = true;
    }
    assert.strictEqual(threw, true, 'Mutation must throw if persistence fails');
    passed++;
  } catch (err: any) {
    console.error('Workers runtime test failed:', err);
    failed++;
  }

  return { passed, failed };
}
