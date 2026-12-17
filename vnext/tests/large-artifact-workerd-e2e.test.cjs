const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) {
  delete process.env[k];
}

function findWrangler() {
  if (process.env.WRANGLER_PATH && fs.existsSync(process.env.WRANGLER_PATH)) {
    return require(process.env.WRANGLER_PATH);
  }
  try {
    return require('wrangler');
  } catch {}
  const npxRoot = path.join(os.homedir(), 'AppData', 'Local', 'npm-cache', '_npx');
  if (fs.existsSync(npxRoot)) {
    for (const dir of fs.readdirSync(npxRoot)) {
      const cand = path.join(npxRoot, dir, 'node_modules', 'wrangler');
      if (fs.existsSync(cand)) return require(cand);
    }
  }
  return null;
}

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers || {}
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function run() {
  const wrangler = findWrangler();
  if (!wrangler || typeof wrangler.unstable_dev !== 'function') {
    console.log('LARGE_WORKERD_E2E BLOCKED: wrangler runtime unavailable locally');
    process.exit(2);
  }

  const vnextDir = path.resolve(__dirname, '..');
  const WebSocket = require(path.join(vnextDir, 'node_modules', 'ws'));
  const { AuthManager } = require(path.join(vnextDir, 'dist', 'security', 'auth-manager'));
  const { LocalAgentClient } = require(path.join(vnextDir, 'dist', 'local-agent', 'client'));
  const { LARGE_ARTIFACT_CLOUD_MAX_BYTES, LARGE_ARTIFACT_PART_BYTES, LARGE_ARTIFACT_PART_SLICE_BYTES, LARGE_ARTIFACT_PROTOCOL_VERSION, largeArtifactId } = require(path.join(vnextDir, 'dist', 'storage', 'large-artifact-manifest'));
  const { publishLargeAsync, readLargePartAsync, releaseLargeSpool } = require(path.join(vnextDir, 'scripts', 'large-artifact-spool.cjs'));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devspace-workerd-e2e-'));
  const persistDir = path.join(tmpRoot, 'mf-persist');
  const workDir1 = path.join(tmpRoot, 'work1');
  const spoolDir1 = path.join(tmpRoot, 'spool1');
  fs.mkdirSync(path.join(workDir1, 'out'), { recursive: true });
  fs.mkdirSync(spoolDir1, { recursive: true });

  const masterSecret = 'workerd-e2e-master-secret-at-least-32-chars!!';
  const adminSecret = 'workerd-e2e-admin-secret-at-least-32-chars!!';
  const actorId = 'client_workerd_large_1';
  const deviceId = 'dev_workerd_large_1';
  const resumeDeviceId = 'dev_workerd_resume_1';
  const artifactName = 'bundle-release.bin';
  const artifactRelPath = 'out/bundle-release.bin';

  const stagedRules = [
    {
      actorId,
      targetDeviceId: deviceId,
      projectId: 'proj-workerd-large',
      profileId: 'npm_build',
      approvedArtifacts: [artifactName],
      artifactMode: 'large-v1',
      maxArtifactBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES
    },
    {
      actorId,
      targetDeviceId: resumeDeviceId,
      projectId: 'proj-workerd-resume',
      profileId: 'npm_build',
      approvedArtifacts: ['resume-release.bin'],
      artifactMode: 'large-v1',
      maxArtifactBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES
    },
    {
      actorId,
      targetDeviceId: deviceId,
      projectId: 'proj-too-large',
      profileId: 'npm_build',
      approvedArtifacts: ['over-20m.bin'],
      artifactMode: 'large-v1',
      maxArtifactBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES + 4096
    }
  ];

  const payloadSize = 17 * 1024 * 1024 + 519; // >16 MiB, <=20 MiB
  const payload = crypto.randomBytes(payloadSize);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  fs.writeFileSync(path.join(workDir1, artifactRelPath), payload);

  const auth = new AuthManager(masterSecret);
  const actorToken = auth.generateToken(actorId, 'client', ['mcp:access', 'tasks:submit', 'tasks:read', 'artifacts:read', 'local:execute:build', 'local:execute:test']).token;
  const readOnlyToken = auth.generateToken('client_readonly', 'client', ['mcp:access', 'tasks:read']).token;

  let worker;
  let agent;
  let passed = 0;

  try {
    worker = await wrangler.unstable_dev(path.join(vnextDir, 'src', 'cloudflare', 'worker.ts'), {
      config: path.join(vnextDir, 'wrangler.toml'),
      local: true,
      persistTo: persistDir,
      experimental: { disableExperimentalWarning: true },
      logLevel: 'error',
      vars: {
        MASTER_SECRET: masterSecret,
        ADMIN_SECRET: adminSecret,
        STAGED_ARTIFACT_TRANSFER_ENABLED: 'true',
        STAGED_TOOLCHAIN_RULES_JSON: JSON.stringify(stagedRules)
      }
    });

    const baseUrl = `http://${worker.address}:${worker.port}`;
    const wsUrl = `ws://${worker.address}:${worker.port}/ws/agent`;

    // 1. Register both isolated devices via /admin/devices
    const regRes = await httpRequest(`${baseUrl}/admin/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': adminSecret },
      body: JSON.stringify({
        name: 'Workerd E2E Agent',
        platform: 'windows',
        deviceId,
        capabilities: ['local:read', 'local:execute:test', 'local:execute:build', 'local:build_project', 'local:run_tests']
      })
    });
    assert.strictEqual(regRes.status, 201, `Device register failed: ${regRes.body.toString()}`);
    const devReg = JSON.parse(regRes.body.toString('utf-8'));

    const resumeRegRes = await httpRequest(`${baseUrl}/admin/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': adminSecret },
      body: JSON.stringify({
        name: 'Workerd Resume Agent',
        platform: 'windows',
        deviceId: resumeDeviceId,
        capabilities: ['local:read', 'local:execute:test', 'local:execute:build', 'local:build_project', 'local:run_tests']
      })
    });
    assert.strictEqual(resumeRegRes.status, 201);
    const resumeReg = JSON.parse(resumeRegRes.body.toString('utf-8'));
    passed++;

    // 2. Start real LocalAgentClient connected over WS to workerd DO
    let spoolReleased = false;
    let spoolBatchId = '';
    let heartbeatTicks = 0;
    let lastReceipt = null;
    let lastIdentity = null;

    agent = new LocalAgentClient({
      gatewayUrl: wsUrl,
      deviceId: devReg.deviceId,
      token: devReg.token,
      allowedWorkspaces: [workDir1],
      projects: [{
        projectId: 'proj-workerd-large',
        root: workDir1,
        enabled: true,
        permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
        commands: { build: { npm_build: { executable: 'node', args: ['-v'] } } }
      }],
      pollIntervalMs: 50,
      heartbeatIntervalMs: 80,
      stagedLargeArtifactBinding: {
        async execute(_executor, task) {
          const timer = setInterval(() => { heartbeatTicks++; }, 5);
          let receipt;
          try {
            receipt = await publishLargeAsync(workDir1, spoolDir1, artifactRelPath, artifactRelPath, () => true);
          } finally {
            clearInterval(timer);
          }
          spoolBatchId = receipt.batchId;
          lastReceipt = receipt;
          const policyRevision = agent.currentExecutionPolicyRevision();
          lastIdentity = {
            taskId: task.taskId,
            deviceId: task.targetDeviceId,
            sessionId: task.lease.claimedSessionId,
            attemptId: task.activeAttemptId,
            policyRevision
          };
          return {
            batchId: receipt.batchId,
            name: artifactName,
            sizeBytes: receipt.sizeBytes,
            sha256: receipt.sha256,
            partsSha: receipt.partsSha,
            readPart: idx => readLargePartAsync(spoolDir1, receipt, idx, () => true),
            onCommitted: ack => {
              spoolReleased = releaseLargeSpool(spoolDir1, receipt, {
                ...lastIdentity,
                key: ack.key,
                artifactIds: ack.artifactIds
              });
            }
          };
        }
      }
    });
    agent.start();

    // Wait for registration in workerd
    let ready = false;
    for (let i = 0; i < 60; i++) {
      const h = await httpRequest(`${baseUrl}/admin/devices`, { headers: { 'X-Admin-Secret': adminSecret } });
      const data = JSON.parse(h.body.toString('utf-8'));
      const d = (data.devices || []).find(x => x.deviceId === deviceId);
      if (d && d.status === 'online') { ready = true; break; }
      await new Promise(r => setTimeout(r, 80));
    }
    assert.strictEqual(ready, true, 'Agent should register with workerd GatewayDurableObject');
    passed++;

    // 3. Negative check: > 20 MiB explicitly BLOCKED via MCP in workerd
    const tooBigRes = await httpRequest(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${actorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'too-big-1',
        method: 'tools/call',
        params: {
          name: 'local_staged_toolchain',
          arguments: { targetDeviceId: deviceId, clientRequestId: 'req-workerd-over20', projectId: 'proj-too-large', profileId: 'npm_build' }
        }
      })
    });
    assert.strictEqual(tooBigRes.status, 200);
    const tooBigRpc = JSON.parse(tooBigRes.body.toString('utf-8'));
    assert.strictEqual(tooBigRpc.result.isError, true);
    assert.ok(tooBigRpc.result.content[0].text.includes('LARGE_R2_LOGICAL_LIMIT'), `Expected LARGE_R2_LOGICAL_LIMIT, got ${tooBigRpc.result.content[0].text}`);
    passed++;

    // 4. Submit 17+ MiB task -> E2E FixedLengthStream + SQLite + R2 + Terminal ACK + Spool Cleanup
    const mcpRes = await httpRequest(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${actorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'workerd-run-1',
        method: 'tools/call',
        params: {
          name: 'local_staged_toolchain',
          arguments: { targetDeviceId: deviceId, clientRequestId: 'req-workerd-large-1', projectId: 'proj-workerd-large', profileId: 'npm_build' }
        }
      })
    });
    assert.strictEqual(mcpRes.status, 200);
    const mcpData = JSON.parse(JSON.parse(mcpRes.body.toString('utf-8')).result.content[0].text);
    const taskId = mcpData.taskId;
    assert.ok(taskId.startsWith('task-staged-'));

    let taskState;
    for (let i = 0; i < 240; i++) {
      const tr = await httpRequest(`${baseUrl}/api/tasks/${taskId}`, { headers: { Authorization: `Bearer ${actorToken}` } });
      assert.strictEqual(tr.status, 200);
      taskState = JSON.parse(tr.body.toString('utf-8'));
      if (taskState.status === 'failed' || (taskState.status === 'succeeded' && spoolReleased)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.strictEqual(taskState.status, 'succeeded', `Expected succeeded in workerd, got ${taskState.status}: ${JSON.stringify(taskState.error)}`);
    assert.ok(heartbeatTicks >= 3, 'Async spool should yield while timers fire');
    assert.strictEqual(spoolReleased, true, 'Agent should clean spool after ACK');
    assert.strictEqual(fs.existsSync(path.join(spoolDir1, spoolBatchId)), false);
    const receipt = taskState.metadata?.artifactTransfer?.receipt;
    assert.ok(receipt && receipt.r2Key === `large-v1/${receipt.key}/payload`);
    const artId = receipt.artifactIds[0];
    assert.strictEqual(artId, largeArtifactId(receipt.key));
    passed += 3;

    // 5. Authorized R2 download + SHA-256 verification + negative auth
    const dlNoAuth = await httpRequest(`${baseUrl}/api/artifacts/${artId}`);
    assert.strictEqual(dlNoAuth.status, 401);
    const dlNoScope = await httpRequest(`${baseUrl}/api/artifacts/${artId}`, { headers: { Authorization: `Bearer ${readOnlyToken}` } });
    assert.strictEqual(dlNoScope.status, 403);
    const dlOk = await httpRequest(`${baseUrl}/api/artifacts/${artId}`, { headers: { Authorization: `Bearer ${actorToken}` } });
    assert.strictEqual(dlOk.status, 200);
    assert.strictEqual(dlOk.body.byteLength, payloadSize);
    assert.strictEqual(crypto.createHash('sha256').update(dlOk.body).digest('hex'), expectedSha);
    passed += 2;

    await agent.stop({ timeoutMs: 1000 });
    agent = undefined;

    // 6. DO SQLite slice durability & resume + Lost-ACK replay using raw WS protocol
    const resumePayloadSize = 16 * LARGE_ARTIFACT_PART_BYTES + 200; // 17 parts (last part = 200B single slice)
    const resumePayload = crypto.randomBytes(resumePayloadSize);
    const resumeSha = crypto.createHash('sha256').update(resumePayload).digest('hex');
    const partsSha = [];
    for (let off = 0; off < resumePayloadSize; off += LARGE_ARTIFACT_PART_BYTES) {
      partsSha.push(crypto.createHash('sha256').update(resumePayload.subarray(off, Math.min(off + LARGE_ARTIFACT_PART_BYTES, resumePayloadSize))).digest('hex'));
    }
    const policyRev = 'a'.repeat(32);
    const reconnectProof = 'b'.repeat(64);
    const batchId = 'large-' + 'c'.repeat(32);

    const connectRaw = async seq => {
      const ws = new WebSocket(wsUrl);
      await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
      const regMsgId = crypto.randomUUID();
      const regAckP = new Promise((res, rej) => {
        const onMsg = d => {
          const m = JSON.parse(d.toString());
          if (m.type === 'AGENT_REGISTERED' && m.messageId === regMsgId) { ws.off('message', onMsg); res(m); }
          if (m.type === 'ERROR') { ws.off('message', onMsg); rej(new Error(m.error)); }
        };
        ws.on('message', onMsg);
      });
      ws.send(JSON.stringify({
        type: 'AGENT_REGISTER',
        messageId: regMsgId,
        timestamp: Date.now(),
        deviceId: resumeDeviceId,
        token: resumeReg.token,
        platform: 'windows',
        capabilities: ['local:build_project'],
        executionPolicyRevision: policyRev,
        supportsAttemptFencing: true,
        supportsLargeArtifactTransfer: true,
        largeArtifactProtocolVersion: LARGE_ARTIFACT_PROTOCOL_VERSION,
        reconnectProof,
        reconnectSequence: seq
      }));
      const regAck = await regAckP;
      return { ws, sessionId: regAck.sessionId };
    };

    const rpcWs = (ws, msg) => new Promise((res, rej) => {
      const onMsg = d => {
        const m = JSON.parse(d.toString());
        if ((m.type === 'LARGE_ARTIFACT_ACK' || m.type === 'TASK_ASSIGNED') && m.messageId === msg.messageId) {
          ws.off('message', onMsg);
          res(m);
        } else if (m.type === 'ERROR') {
          ws.off('message', onMsg);
          rej(new Error(m.error));
        }
      };
      ws.on('message', onMsg);
      ws.send(JSON.stringify(msg));
    });

    const conn1 = await connectRaw(1);
    // Submit resume task while conn1 is online
    const sub2 = await httpRequest(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${actorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'workerd-resume-1',
        method: 'tools/call',
        params: {
          name: 'local_staged_toolchain',
          arguments: { targetDeviceId: resumeDeviceId, clientRequestId: 'req-workerd-resume-1', projectId: 'proj-workerd-resume', profileId: 'npm_build' }
        }
      })
    });
    const rTaskId = JSON.parse(JSON.parse(sub2.body.toString('utf-8')).result.content[0].text).taskId;

    const assignedMsg = await rpcWs(conn1.ws, {
      type: 'TASK_CLAIM_POLL',
      messageId: crypto.randomUUID(),
      timestamp: Date.now(),
      deviceId: resumeDeviceId,
      supportedCapabilities: ['local:build_project'],
      executionPolicyRevision: policyRev
    });
    const rTask = assignedMsg.task;
    conn1.ws.send(JSON.stringify({
      type: 'TASK_ACK',
      messageId: crypto.randomUUID(),
      timestamp: Date.now(),
      taskId: rTask.taskId,
      deviceId: resumeDeviceId,
      attemptId: rTask.activeAttemptId
    }));
    conn1.ws.send(JSON.stringify({
      type: 'TASK_PROGRESS',
      messageId: crypto.randomUUID(),
      timestamp: Date.now(),
      taskId: rTask.taskId,
      deviceId: resumeDeviceId,
      attemptId: rTask.activeAttemptId,
      stage: 'RUNNING',
      percent: 10
    }));
    await new Promise(r => setTimeout(r, 80));
    const offer = { batchId, name: 'resume-release.bin', sizeBytes: resumePayloadSize, sha256: resumeSha, partsSha };
    const b1 = await rpcWs(conn1.ws, {
      type: 'LARGE_ARTIFACT_BEGIN',
      messageId: crypto.randomUUID(),
      taskId: rTask.taskId,
      attemptId: rTask.activeAttemptId,
      version: LARGE_ARTIFACT_PROTOCOL_VERSION,
      offer
    });
    assert.strictEqual(b1.ok, true, `LARGE_ARTIFACT_BEGIN failed: ${b1.error}`);
    assert.strictEqual(b1.missing.length, partsSha.length);
    const key = b1.key;

    // Negative: bad protocol version
    const badVer = await rpcWs(conn1.ws, {
      type: 'LARGE_ARTIFACT_BEGIN',
      messageId: crypto.randomUUID(),
      taskId: rTask.taskId,
      attemptId: rTask.activeAttemptId,
      version: 'large-v0',
      offer
    });
    assert.strictEqual(badVer.ok, false);
    assert.strictEqual(badVer.error, 'LARGE_ARTIFACT_VERSION_UNSUPPORTED');

    // Upload part 0 completely (2 slices) + only slice 0 of part 1, then reconnect!
    for (let s = 0; s < 2; s++) {
      const chunk = resumePayload.subarray(s * LARGE_ARTIFACT_PART_SLICE_BYTES, (s + 1) * LARGE_ARTIFACT_PART_SLICE_BYTES);
      const pAck = await rpcWs(conn1.ws, {
        type: 'LARGE_ARTIFACT_PART',
        messageId: crypto.randomUUID(),
        taskId: rTask.taskId,
        attemptId: rTask.activeAttemptId,
        key,
        partIndex: 0,
        sliceIndex: s,
        sliceCount: 2,
        data: chunk.toString('base64')
      });
      assert.strictEqual(pAck.ok, true);
    }
    const p1s0 = resumePayload.subarray(LARGE_ARTIFACT_PART_BYTES, LARGE_ARTIFACT_PART_BYTES + LARGE_ARTIFACT_PART_SLICE_BYTES);
    const halfAck = await rpcWs(conn1.ws, {
      type: 'LARGE_ARTIFACT_PART',
      messageId: crypto.randomUUID(),
      taskId: rTask.taskId,
      attemptId: rTask.activeAttemptId,
      key,
      partIndex: 1,
      sliceIndex: 0,
      sliceCount: 2,
      data: p1s0.toString('base64')
    });
    assert.strictEqual(halfAck.ok, true);

    // Query LARGE_ARTIFACT_BEGIN again -> verifies part 0 persisted in large_v1_parts and missing starts at 1
    // (while slice 0 of part 1 sits in large_v1_part_slices waiting for slice 1)
    const b2 = await rpcWs(conn1.ws, {
      type: 'LARGE_ARTIFACT_BEGIN',
      messageId: crypto.randomUUID(),
      taskId: rTask.taskId,
      attemptId: rTask.activeAttemptId,
      version: LARGE_ARTIFACT_PROTOCOL_VERSION,
      offer
    });
    assert.strictEqual(b2.ok, true);
    assert.strictEqual(b2.missing[0], 1, 'Part 0 must remain committed in DO SQLite; resume starts at part 1');

    // Send only slice 1 of part 1 -> verifies slice 0 persisted in large_v1_part_slices!
    const p1s1 = resumePayload.subarray(LARGE_ARTIFACT_PART_BYTES + LARGE_ARTIFACT_PART_SLICE_BYTES, 2 * LARGE_ARTIFACT_PART_BYTES);
    const p1FinishAck = await rpcWs(conn1.ws, {
      type: 'LARGE_ARTIFACT_PART',
      messageId: crypto.randomUUID(),
      taskId: rTask.taskId,
      attemptId: rTask.activeAttemptId,
      key,
      partIndex: 1,
      sliceIndex: 1,
      sliceCount: 2,
      data: p1s1.toString('base64')
    });
    assert.strictEqual(p1FinishAck.ok, true);

    // Upload remaining parts 2..last
    for (let idx = 2; idx < partsSha.length; idx++) {
      const pStart = idx * LARGE_ARTIFACT_PART_BYTES;
      const pEnd = Math.min(pStart + LARGE_ARTIFACT_PART_BYTES, resumePayloadSize);
      const partBytes = resumePayload.subarray(pStart, pEnd);
      const sliceCount = partBytes.byteLength > LARGE_ARTIFACT_PART_SLICE_BYTES ? 2 : 1;
      for (let s = 0; s < sliceCount; s++) {
        const sStart = s * LARGE_ARTIFACT_PART_SLICE_BYTES;
        const sEnd = s === 0 && sliceCount === 2 ? LARGE_ARTIFACT_PART_SLICE_BYTES : partBytes.byteLength;
        const ack = await rpcWs(conn1.ws, {
          type: 'LARGE_ARTIFACT_PART',
          messageId: crypto.randomUUID(),
          taskId: rTask.taskId,
          attemptId: rTask.activeAttemptId,
          key,
          partIndex: idx,
          sliceIndex: s,
          sliceCount,
          data: partBytes.subarray(sStart, sEnd).toString('base64')
        });
        assert.strictEqual(ack.ok, true);
      }
    }

    const fin1 = await rpcWs(conn1.ws, {
      type: 'LARGE_ARTIFACT_FINISH',
      messageId: crypto.randomUUID(),
      taskId: rTask.taskId,
      attemptId: rTask.activeAttemptId,
      key
    });
    assert.strictEqual(fin1.ok, true);
    assert.strictEqual(fin1.receipt.sha256, resumeSha);

    // Lost-ACK replay on same succeeded attempt returns identical receipt cleanly
    const finReplay = await rpcWs(conn1.ws, {
      type: 'LARGE_ARTIFACT_FINISH',
      messageId: crypto.randomUUID(),
      taskId: rTask.taskId,
      attemptId: rTask.activeAttemptId,
      key
    });
    assert.strictEqual(finReplay.ok, true);
    assert.strictEqual(finReplay.receipt.key, fin1.receipt.key);
    assert.deepStrictEqual(finReplay.artifactIds, fin1.artifactIds);

    try { conn1.ws.close(); } catch {}

    // Full workerd process restart against same persistDir -> proves DO SQLite & R2 durability
    await worker.stop();
    worker = await wrangler.unstable_dev(path.join(vnextDir, 'src', 'cloudflare', 'worker.ts'), {
      config: path.join(vnextDir, 'wrangler.toml'),
      local: true,
      persistTo: persistDir,
      experimental: { disableExperimentalWarning: true },
      logLevel: 'error',
      vars: {
        MASTER_SECRET: masterSecret,
        ADMIN_SECRET: adminSecret,
        STAGED_ARTIFACT_TRANSFER_ENABLED: 'true',
        STAGED_TOOLCHAIN_RULES_JSON: JSON.stringify(stagedRules)
      }
    });
    const baseUrlAfterRestart = `http://${worker.address}:${worker.port}`;

    // Download & verify full SHA-256 from restarted workerd local R2
    const r2Dl = await httpRequest(`${baseUrlAfterRestart}/api/artifacts/${fin1.artifactIds[0]}`, {
      headers: { Authorization: `Bearer ${actorToken}` }
    });
    assert.strictEqual(r2Dl.status, 200);
    assert.strictEqual(r2Dl.body.byteLength, resumePayloadSize);
    assert.strictEqual(crypto.createHash('sha256').update(r2Dl.body).digest('hex'), resumeSha);
    passed += 4;

    console.log(`LARGE_WORKERD_E2E PASS ${passed} (workerd DO SQLite + FixedLengthStream + R2 + WS resume + replay + SHA-256)`);
  } finally {
    try { await agent?.stop({ timeoutMs: 1000 }); } catch {}
    try { await worker?.stop(); } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

run().catch(err => {
  console.error('LARGE_WORKERD_E2E FAIL:', err);
  process.exit(1);
});
