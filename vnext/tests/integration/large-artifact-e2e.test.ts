import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import { GatewayServer } from '../../src/gateway/server';
import { LocalAgentClient } from '../../src/local-agent/client';
import { LARGE_ARTIFACT_CLOUD_MAX_BYTES, LARGE_ARTIFACT_PROTOCOL_VERSION, largeArtifactId } from '../../src/storage/large-artifact-manifest';
import { handleLargeArtifactTransferMessage } from '../../src/gateway/large-artifact-protocol';

const { publishLargeAsync, readLargePartAsync, releaseLargeSpool } = require('../../scripts/large-artifact-spool.cjs');

function requestJsonOrBytes(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

export async function runLargeArtifactE2ETests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'devspace-large-e2e-')));
  const gatewayStorage = path.join(tmpRoot, 'gateway-storage');
  const workspaceDir = path.join(tmpRoot, 'workspace');
  const spoolDir = path.join(tmpRoot, 'spool');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(spoolDir, { recursive: true });

  const artifactRelPath = 'build/app-release.bin';
  const artifactName = 'app-release.bin';
  const payloadSize = 17 * 1024 * 1024 + 137; // >16 MiB & <=20 MiB
  const payload = crypto.randomBytes(payloadSize);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  fs.mkdirSync(path.join(workspaceDir, 'build'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, artifactRelPath), payload);

  const actorId = 'client_large_e2e';
  const expectedDeviceId = 'dev_large_e2e_1';

  const server = new GatewayServer({
    port: 0,
    host: '127.0.0.1',
    storageDir: gatewayStorage,
    masterSecret: 'large-e2e-test-master-secret-32-chars!!',
    enableStagedArtifactTransfer: true,
    stagedToolchainRules: [
      {
        actorId,
        targetDeviceId: expectedDeviceId,
        projectId: 'proj-large',
        profileId: 'npm_build',
        approvedArtifacts: [artifactName],
        artifactMode: 'large-v1',
        maxArtifactBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES
      },
      {
        actorId,
        targetDeviceId: expectedDeviceId,
        projectId: 'proj-too-large',
        profileId: 'npm_build',
        approvedArtifacts: ['huge-release.bin'],
        artifactMode: 'large-v1',
        maxArtifactBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES + 1024
      }
    ]
  });

  let agent: LocalAgentClient | undefined;
  let lastReceipt: any;
  let spoolReleased = false;
  let spoolBatchId = '';
  let heartbeatTicksDuringSpool = 0;

  try {
    await server.start();
    const port = (server.httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Register test client & scopes
    server.authManager.registerClient('Large E2E Client', ['tasks:submit', 'tasks:read', 'artifacts:read', 'local:execute:build', 'local:execute:test']);
    // Ensure actorId matches rule.actorId for strict MCP admission check
    const actorToken = server.authManager.generateToken(
      actorId,
      'client',
      ['tasks:submit', 'tasks:read', 'artifacts:read', 'local:execute:build', 'local:execute:test']
    ).token;
    const limitedToken = server.authManager.generateToken(
      'client_no_artifact_scope',
      'client',
      ['tasks:read']
    ).token;
    const deviceReg = server.authManager.registerDevice('Large Worker', 'windows', ['local:read', 'local:execute:test', 'local:execute:build', 'local:build_project', 'local:run_tests'], expectedDeviceId);

    // Enable cloud 20 MiB enforcement to verify >20 MiB explicit BLOCKED rejection
    server.taskRouter.setCloudLargeArtifactOnly(true);

    let lastTaskIdentity: { taskId: string; deviceId: string; sessionId: string; attemptId: string; policyRevision: string } | undefined;

    agent = new LocalAgentClient({
      gatewayUrl: `ws://127.0.0.1:${port}/ws/agent`,
      deviceId: deviceReg.deviceId,
      token: deviceReg.token,
      allowedWorkspaces: [workspaceDir],
      projects: [
        {
          projectId: 'proj-large',
          root: workspaceDir,
          enabled: true,
          permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
          commands: {
            build: {
              npm_build: { executable: 'node', args: ['-v'] }
            }
          }
        }
      ],
      pollIntervalMs: 40,
      heartbeatIntervalMs: 80,
      stagedLargeArtifactBinding: {
        async execute(_executor, task) {
          let allowed = true;
          const timer = setInterval(() => { heartbeatTicksDuringSpool++; }, 5);
          let spoolReceipt: any;
          try {
            spoolReceipt = await publishLargeAsync(workspaceDir, spoolDir, artifactRelPath, artifactRelPath, () => allowed);
          } finally {
            clearInterval(timer);
          }
          spoolBatchId = spoolReceipt.batchId;
          lastReceipt = spoolReceipt;
          const policyRevision = (agent as any).currentExecutionPolicyRevision();
          lastTaskIdentity = {
            taskId: task.taskId,
            deviceId: task.targetDeviceId!,
            sessionId: task.lease!.claimedSessionId!,
            attemptId: task.activeAttemptId!,
            policyRevision
          };
          return {
            batchId: spoolReceipt.batchId,
            name: artifactName,
            sizeBytes: spoolReceipt.sizeBytes,
            sha256: spoolReceipt.sha256,
            partsSha: spoolReceipt.partsSha,
            readPart: index => readLargePartAsync(spoolDir, spoolReceipt, index, () => true),
            onCommitted: ack => {
              spoolReleased = releaseLargeSpool(spoolDir, spoolReceipt, {
                ...lastTaskIdentity,
                key: ack.key,
                artifactIds: ack.artifactIds
              });
            }
          };
        }
      }
    });
    agent.start();

    // Wait for agent registration & check supportsLargeArtifactTransfer + version negotiation
    let connectedAgent: any;
    for (let i = 0; i < 40; i++) {
      const agents = server.connectionManager.getConnectedAgents({ healthyOnly: true });
      if (agents.length === 1) {
        connectedAgent = agents[0];
        break;
      }
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(connectedAgent, 'Agent should register with GatewayServer');
    assert.strictEqual(connectedAgent.supportsLargeArtifactTransfer, true, 'Agent should negotiate large-v1');
    assert.strictEqual(connectedAgent.largeArtifactProtocolVersion, LARGE_ARTIFACT_PROTOCOL_VERSION);
    passed++;

    // Negative test 1: Cloud 20 MiB ceiling explicitly BLOCKED
    let blockedErr = '';
    try {
      server.taskRouter.submitStagedToolchain({
        targetDeviceId: expectedDeviceId,
        clientRequestId: 'req-too-big-01',
        projectId: 'proj-too-large',
        profileId: 'npm_build'
      }, ['tasks:submit', 'local:execute:build'], actorId);
    } catch (err: any) {
      blockedErr = err.message;
    }
    assert.strictEqual(blockedErr, 'LARGE_R2_LOGICAL_LIMIT', 'Over 20 MiB rule must be explicitly BLOCKED');
    passed++;

    // Negative test 2: Protocol version mismatch rejected cleanly
    const versionAck = await handleLargeArtifactTransferMessage(
      (server.connectionManager as any).largeArtifactTransfer,
      {
        type: 'LARGE_ARTIFACT_BEGIN',
        messageId: 'msg-bad-ver',
        taskId: 'task-1',
        attemptId: 'att-1',
        version: 'large-v0' as any,
        offer: { batchId: 'large-' + 'a'.repeat(32), name: artifactName, sizeBytes: payloadSize, sha256: expectedSha, partsSha: [] }
      },
      { deviceId: expectedDeviceId, sessionId: connectedAgent.sessionId, policyRevision: connectedAgent.executionPolicyRevision },
      () => true
    );
    assert.strictEqual(versionAck.ok, false);
    assert.strictEqual(versionAck.error, 'LARGE_ARTIFACT_VERSION_UNSUPPORTED');
    passed++;

    // E2E 3: Submit valid large-v1 staged toolchain task via MCP HTTP POST /mcp
    const mcpRes = await requestJsonOrBytes(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${actorToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'large-run-1',
        method: 'tools/call',
        params: {
          name: 'local_staged_toolchain',
          arguments: {
            targetDeviceId: expectedDeviceId,
            clientRequestId: 'req-large-e2e-01',
            projectId: 'proj-large',
            profileId: 'npm_build'
          }
        }
      })
    });
    assert.strictEqual(mcpRes.status, 200);
    const mcpParsed = JSON.parse(mcpRes.body.toString('utf-8'));
    const submitted = JSON.parse(mcpParsed.result.content[0].text);
    const taskId = submitted.taskId;
    assert.ok(taskId.startsWith('task-staged-'), 'Should return deterministic staged taskId');

    // Wait for completion + agent post-ACK spool cleanup
    let task = server.taskStore.getTask(taskId);
    for (let i = 0; i < 120; i++) {
      task = server.taskStore.getTask(taskId);
      if (task?.status === 'failed' || (task?.status === 'succeeded' && spoolReleased)) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(task && task.status === 'succeeded', `Expected succeeded task, got ${task?.status}: ${JSON.stringify(task?.error)}`);
    assert.ok(heartbeatTicksDuringSpool >= 3, `Async spool copy must yield to event loop (ticks=${heartbeatTicksDuringSpool})`);
    assert.strictEqual(spoolReleased, true, 'Post-ACK safe cleanup should delete spool files');
    assert.strictEqual(fs.existsSync(path.join(spoolDir, spoolBatchId)), false, 'Spool batch directory must be removed after cleanup');
    passed += 2;

    // Verify receipt & artifact visibility
    const receipt = task.metadata?.artifactTransfer?.receipt;
    assert.ok(receipt && receipt.mode === 'large-v1' && receipt.sha256 === expectedSha);
    const artifactId = receipt.artifactIds[0];
    assert.strictEqual(artifactId, largeArtifactId(receipt.key));
    assert.strictEqual(server.taskStore.isArtifactVisible(taskId, artifactId), true);
    passed++;

    // Lost-ACK replay: calling LARGE_ARTIFACT_FINISH again with same identity + key returns exact same terminal receipt
    assert.ok(lastTaskIdentity, 'Captured task identity');
    const replayAck = await handleLargeArtifactTransferMessage(
      (server.connectionManager as any).largeArtifactTransfer,
      { type: 'LARGE_ARTIFACT_FINISH', messageId: 'msg-replay-ack-1', taskId, attemptId: lastTaskIdentity.attemptId, key: receipt.key },
      { deviceId: lastTaskIdentity.deviceId, sessionId: lastTaskIdentity.sessionId, policyRevision: lastTaskIdentity.policyRevision },
      () => true
    );
    assert.strictEqual(replayAck.ok, true);
    assert.deepStrictEqual(replayAck.artifactIds, [artifactId]);
    assert.strictEqual(replayAck.receipt?.key, receipt.key);
    passed++;

    // Authorized HTTP download & full SHA-256 verification + negative auth checks
    const unauth = await requestJsonOrBytes(`${baseUrl}/api/artifacts/${artifactId}`);
    assert.strictEqual(unauth.status, 401);
    const forbidden = await requestJsonOrBytes(`${baseUrl}/api/artifacts/${artifactId}`, {
      headers: { Authorization: `Bearer ${limitedToken}` }
    });
    assert.strictEqual(forbidden.status, 403);
    const dl = await requestJsonOrBytes(`${baseUrl}/api/artifacts/${artifactId}`, {
      headers: { Authorization: `Bearer ${actorToken}` }
    });
    assert.strictEqual(dl.status, 200);
    assert.strictEqual(dl.body.byteLength, payloadSize);
    assert.strictEqual(crypto.createHash('sha256').update(dl.body).digest('hex'), expectedSha);
    passed++;
  } catch (err) {
    failed++;
    console.error('Large artifact E2E test error:', err);
  } finally {
    try { await agent?.stop({ timeoutMs: 1000 }); } catch {}
    try { await server.stop(); } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }

  const r1Checks = await runR01R05R06ClosureChecks();
  passed += r1Checks.passed;
  failed += r1Checks.failed;

  return { passed, failed };
}

async function runR01R05R06ClosureChecks(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;
  const fsMod = require('fs');
  const osMod = require('os');
  const pathMod = require('path');
  const cryptoMod = require('crypto');
  const assertMod = require('assert');

  const { TaskStore } = require('../../src/storage/task-store');
  const { ArtifactStore } = require('../../src/storage/artifact-store');
  const { FileLargeArtifactReceiver } = require('../../src/storage/large-artifact-receiver');
  const { LargeArtifactTransferCoordinator } = require('../../src/gateway/large-artifact-coordinator');
  const {
    LARGE_ARTIFACT_CLOUD_MAX_BYTES,
    LARGE_ARTIFACT_MIN_BYTES,
    LARGE_ARTIFACT_PART_BYTES,
    LARGE_ARTIFACT_PROTOCOL_VERSION,
    largeArtifactId,
    largeArtifactTransferKey
  } = require('../../src/storage/large-artifact-manifest');
  const {
    createStagedLargeArtifactAgentBinding,
    executeStagedLargeToolchainProfile
  } = require('../../scripts/execute-staged-toolchain');
  const { createStagedGitNetworkBinding } = require('../../scripts/staged-git-network-binding');

  const root = fsMod.realpathSync.native(fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'devspace-r1-closure-')));

  function makeLargeSample(fillByte: number) {
    const buf = Buffer.alloc(LARGE_ARTIFACT_MIN_BYTES, fillByte);
    const sha256 = cryptoMod.createHash('sha256').update(buf).digest('hex');
    const parts: Buffer[] = [];
    const partsSha: string[] = [];
    for (let off = 0; off < buf.byteLength; off += LARGE_ARTIFACT_PART_BYTES) {
      const slice = buf.subarray(off, Math.min(off + LARGE_ARTIFACT_PART_BYTES, buf.byteLength));
      parts.push(slice);
      partsSha.push(cryptoMod.createHash('sha256').update(slice).digest('hex'));
    }
    return { buf, sha256, parts, partsSha };
  }

  try {
    // Test R01-A: Persistence failure during atomic createTask leaves zero partial/unconfigured task
    try {
      const savedTasks = new Map<string, any>();
      const failingAdapter: any = {
        getDeviceAdmissionSync: () => undefined,
        saveDeviceAdmissionSync: () => {},
        getTask: async (id: string) => savedTasks.get(id),
        getTaskSync: (id: string) => savedTasks.get(id),
        saveTask: async (t: any) => { savedTasks.set(t.taskId, t); },
        saveTaskSync: () => {
          throw new Error('SIMULATED_PERSISTENCE_FAILURE');
        },
        listTasks: async () => [...savedTasks.values()],
        deleteTask: async (id: string) => savedTasks.delete(id)
      };
      const store = new TaskStore(undefined, 60000, failingAdapter);
      const taskId = `task-staged-${'a'.repeat(64)}`;
      assertMod.throws(
        () =>
          store.createTask(
            {
              taskId,
              backend: 'local',
              capability: 'local:build_project',
              payload: { projectId: 'proj-r01', profileId: 'npm_build' },
              targetDeviceId: 'dev_r01_a',
              metadata: {
                executionAdmission: {
                  sessionId: 'sess-r01-a',
                  policyRevision: 'b'.repeat(32)
                }
              }
            },
            {
              approved: ['bundle.bin'],
              actorId: 'actor-r01',
              artifactMode: 'large-v1',
              maxArtifactBytes: LARGE_ARTIFACT_MIN_BYTES,
              cloud: true
            }
          ),
        /LOCAL_TASK_PERSISTENCE_UNAVAILABLE|SIMULATED_PERSISTENCE_FAILURE/
      );
      assertMod.strictEqual(store.getTask(taskId), undefined, 'Task must be rolled back on saveTask failure');
      assertMod.strictEqual(store.listTasks().length, 0);
      assertMod.strictEqual(savedTasks.size, 0);
      passed++;
    } catch (err) {
      failed++;
      console.error('R01-A failed:', err);
    }

    // Test R01-B/C/D: Restart atomic admission, stagedPolicyAllows, idempotency consistency, legacy agent rejection
    try {
      const r01GwDir = pathMod.join(root, 'r01-gw');
      const r01Ws = pathMod.join(root, 'r01-ws');
      const r01Spool = pathMod.join(root, 'r01-spool');
      fsMod.mkdirSync(r01Ws, { recursive: true });
      fsMod.mkdirSync(r01Spool, { recursive: true });
      const actorId = 'actor-r01';
      const devLarge = 'dev_r01_large';
      const devLegacy = 'dev_r01_legacy';
      const artifactName = 'bundle.bin';

      const gw1 = new GatewayServer({
        port: 0,
        host: '127.0.0.1',
        storageDir: r01GwDir,
        masterSecret: 'r01-e2e-test-master-secret-32-chars!!',
        enableStagedArtifactTransfer: true,
        stagedToolchainRules: [
          {
            actorId,
            targetDeviceId: devLarge,
            projectId: 'proj-r01',
            profileId: 'npm_build',
            approvedArtifacts: [artifactName],
            artifactMode: 'large-v1',
            maxArtifactBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES
          },
          {
            actorId,
            targetDeviceId: devLegacy,
            projectId: 'proj-r01',
            profileId: 'npm_build',
            approvedArtifacts: [artifactName],
            artifactMode: 'large-v1',
            maxArtifactBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES
          }
        ]
      });
      gw1.taskRouter.setCloudLargeArtifactOnly(true);
      await gw1.start();
      const port1 = (gw1.httpServer.address() as AddressInfo).port;
      const legacyReg = gw1.authManager.registerDevice('Legacy Worker', 'windows', ['local:execute:build', 'local:build_project'], devLegacy);
      const legacyAgent = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port1}/ws/agent`,
        deviceId: devLegacy,
        token: legacyReg.token,
        allowedWorkspaces: [r01Ws],
        projects: [{
          projectId: 'proj-r01',
          root: r01Ws,
          enabled: true,
          permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
          commands: { build: { npm_build: { executable: 'node', args: ['-v'] } } }
        }],
        pollIntervalMs: 50,
        heartbeatIntervalMs: 100,
        stagedArtifactBinding: {
          async execute() {
            throw new Error('Legacy staged-v1 agent must never run large-v1 task');
          }
        }
      });
      legacyAgent.start();

      // Wait for legacy agent to register
      for (let i = 0; i < 40; i++) {
        if (gw1.connectionManager.getConnectedAgents({ healthyOnly: true }).length === 1) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const regLegacy = gw1.connectionManager.getAgent(devLegacy);
      assertMod.ok(regLegacy);
      assertMod.strictEqual(regLegacy.supportsLargeArtifactTransfer, false);

      // Register large device in AuthManager + create atomic task on gw1
      gw1.authManager.registerDevice('Large Worker', 'windows', ['local:execute:build', 'local:build_project'], devLarge);
      const reqPayload = {
        targetDeviceId: devLarge,
        clientRequestId: 'req-r01-atomic-1',
        projectId: 'proj-r01',
        profileId: 'npm_build'
      };
      const fakeLargeAgentIdSession = 'sess-r01-mock';
      const mockLargeSocket = { readyState: 1, send() {}, close() {}, on() {} };
      const mockLargeAgent = {
        deviceId: devLarge,
        name: 'large-dev',
        platform: 'windows',
        capabilities: ['local:build_project'],
        sessionId: fakeLargeAgentIdSession,
        executionPolicyRevision: 'c'.repeat(32),
        supportsAttemptFencing: true,
        supportsLargeArtifactTransfer: true,
        largeArtifactProtocolVersion: LARGE_ARTIFACT_PROTOCOL_VERSION,
        socket: mockLargeSocket,
        connectedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
        ip: '127.0.0.1'
      };
      (gw1.connectionManager as any).agents.set(devLarge, mockLargeAgent);
      (gw1.connectionManager as any).sockets.set(mockLargeSocket, mockLargeAgent);

      const created = gw1.taskRouter.submitStagedToolchain(
        reqPayload,
        ['tasks:submit', 'local:execute:build'],
        actorId
      );
      assertMod.strictEqual(created.task.metadata?.artifactTransfer?.mode, 'large-v1');
      assertMod.strictEqual(created.task.metadata?.artifactTransfer?.maxSizeBytes, LARGE_ARTIFACT_CLOUD_MAX_BYTES);
      assertMod.strictEqual(created.task.metadata?.stagedAdmission?.actorId, actorId);
      assertMod.strictEqual(created.task.metadata?.executionAdmission?.policyRevision, 'c'.repeat(32));

      // Idempotent replay under identical rule returns exact same taskId
      const replaySame = gw1.taskRouter.submitStagedToolchain(
        reqPayload,
        ['tasks:submit', 'local:execute:build'],
        actorId
      );
      assertMod.strictEqual(replaySame.taskId, created.taskId);

      // Legacy staged-v1 agent must NEVER be admitted or dispatched a large-v1 task
      assertMod.throws(
        () =>
          gw1.taskRouter.submitStagedToolchain(
            {
              targetDeviceId: devLegacy,
              clientRequestId: 'req-r01-legacy-deny',
              projectId: 'proj-r01',
              profileId: 'npm_build'
            },
            ['tasks:submit', 'local:execute:build'],
            actorId
          ),
        /EXECUTION_TARGET_NOT_ELIGIBLE/
      );
      const claimLegacyDirect = gw1.taskStore.claimTaskById(
        created.taskId,
        devLegacy,
        60000,
        regLegacy.sessionId,
        regLegacy.executionPolicyRevision,
        true,
        false
      );
      assertMod.strictEqual(claimLegacyDirect, undefined, 'Legacy staged-v1 agent must not claim large-v1 task');

      await legacyAgent.stop({ timeoutMs: 500 });
      await gw1.stop();

      // Restart GatewayServer with SHRUNK maxArtifactBytes -> stagedPolicyAllows & idempotency replay must FAIL CLOSED
      const gwShrunk = new GatewayServer({
        port: 0,
        host: '127.0.0.1',
        storageDir: r01GwDir,
        masterSecret: 'r01-e2e-test-master-secret-32-chars!!',
        enableStagedArtifactTransfer: true,
        stagedToolchainRules: [
          {
            actorId,
            targetDeviceId: devLarge,
            projectId: 'proj-r01',
            profileId: 'npm_build',
            approvedArtifacts: [artifactName],
            artifactMode: 'large-v1',
            maxArtifactBytes: LARGE_ARTIFACT_MIN_BYTES + 1024 // shrunk below LARGE_ARTIFACT_CLOUD_MAX_BYTES!
          }
        ]
      });
      gwShrunk.taskRouter.setCloudLargeArtifactOnly(true);
      const reloaded = gwShrunk.taskStore.getTask(created.taskId);
      assertMod.ok(reloaded, 'Task must survive restart with full atomic admission');
      assertMod.strictEqual(reloaded.metadata?.artifactTransfer?.mode, 'large-v1');
      assertMod.strictEqual(
        (gwShrunk.taskRouter as any).stagedPolicyAllows(reloaded),
        false,
        'stagedPolicyAllows must reject persisted task when rule capacity shrinks'
      );
      assertMod.throws(
        () =>
          gwShrunk.taskRouter.submitStagedToolchain(
            reqPayload,
            ['tasks:submit', 'local:execute:build'],
            actorId
          ),
        /STAGED_TOOLCHAIN_POLICY_DENIED|IDEMPOTENCY|STAGED/i
      );
      passed++;
    } catch (err) {
      failed++;
      console.error('R01-B/C/D failed:', err);
    }

    // Test R05: Controlled build artifact -> spool -> uploader -> ArtifactStore & Git Network fail-closed gates
    try {
      const r05Root = pathMod.join(root, 'r05');
      const repoRoot = pathMod.join(r05Root, 'repo');
      const workDir = pathMod.join(repoRoot, 'work');
      const fenceDir = pathMod.join(r05Root, 'fence');
      const spoolDir = pathMod.join(r05Root, 'spool');
      const toolDir = pathMod.join(r05Root, 'tools');
      fsMod.mkdirSync(workDir, { recursive: true });
      fsMod.mkdirSync(fenceDir, { recursive: true });
      fsMod.mkdirSync(spoolDir, { recursive: true });
      fsMod.mkdirSync(toolDir, { recursive: true });
      fsMod.writeFileSync(pathMod.join(toolDir, 'npm.cmd'), '@echo off\r\n');

      const realRepoRoot = fsMod.realpathSync.native(repoRoot);
      const realFenceDir = fsMod.realpathSync.native(fenceDir);
      const realSpoolDir = fsMod.realpathSync.native(spoolDir);
      const realToolDir = fsMod.realpathSync.native(toolDir);
      const npmPath = fsMod.realpathSync.native(pathMod.join(realToolDir, 'npm.cmd'));

      const { buf: builtPayload, sha256: expectedHash } = makeLargeSample(0x52);

      const policy = {
        projectId: 'proj-r05',
        root: realRepoRoot,
        protectedFenceDirectory: realFenceDir,
        protectedArtifactDirectory: realSpoolDir,
        toolDirectories: [realToolDir],
        planner: {
          tools: { npm: npmPath },
          profiles: ['npm_build']
        },
        approvedArtifacts: {
          npm_build: ['bundle.bin']
        }
      };

      const binding = createStagedLargeArtifactAgentBinding(policy);
      const fakeTask = {
        taskId: 'task-r05-1',
        backend: 'local',
        capability: 'local:build_project',
        requiredScope: 'local:execute:build',
        targetDeviceId: 'dev-r05',
        activeAttemptId: 'att-r05-1',
        lease: { claimedSessionId: 'sess-r05-1' },
        payload: { projectId: 'proj-r05', profileId: 'npm_build' },
        metadata: {
          artifactTransfer: { mode: 'large-v1', approved: ['bundle.bin'], maxSizeBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES },
          executionAdmission: { policyRevision: 'd'.repeat(32) }
        }
      };

      const makeMockRegistry = () => {
        const proj = {
          projectId: 'proj-r05',
          enabled: true,
          canonicalRoot: realRepoRoot,
          permissions: { read: true, write: false, build: true, test: false, hostExecution: true },
          commands: {
            build: {
              npm_build: {
                executable: npmPath,
                args: ['--offline', '--ignore-scripts', 'run', 'build'],
                workingRelativePath: '.',
                timeoutMs: 1800000
              }
            }
          }
        };
        return {
          listProjects: () => [proj],
          getProject: (id: string) => (id === 'proj-r05' ? proj : undefined)
        };
      };

      // Fail closed when native host execution is blocked (no dummy JobRunner allowed as acceptance)
      const blockedExecutor = {
        getRegistry: makeMockRegistry,
        isHostExecutionBlocked: () => true,
        runStagedToolchainCandidate: async () => ({ exitCode: 0, stdout: '', stderr: '' })
      };
      await assertMod.rejects(
        () => binding.execute(blockedExecutor, fakeTask),
        /LOCAL_EXECUTION_RUNTIME_BLOCKED/
      );

      // Controlled build artifact -> spool -> readPart -> ArtifactStore -> releaseLargeSpool
      const controlledExecutor = {
        getRegistry: makeMockRegistry,
        isHostExecutionBlocked: () => false,
        runStagedToolchainCandidate: async (_exe: string, _args: string[], cwd: string) => {
          const outFile = pathMod.join(cwd, 'bundle.bin');
          fsMod.mkdirSync(pathMod.dirname(outFile), { recursive: true });
          fsMod.writeFileSync(outFile, builtPayload);
          return { exitCode: 0, stdout: 'built ok', stderr: '', outputTruncated: false };
        }
      };
      if (process.platform === 'win32') {
        const batch = await binding.execute(controlledExecutor, fakeTask);
        assertMod.strictEqual(batch.name, 'bundle.bin');
        assertMod.strictEqual(batch.sizeBytes, builtPayload.byteLength);
        assertMod.strictEqual(batch.sha256, expectedHash);

        const artStore = new ArtifactStore(pathMod.join(r05Root, 'artifacts'));
        const keyR05 = largeArtifactTransferKey({
          taskId: 'task-r05-1',
          deviceId: 'dev-r05',
          sessionId: 'sess-r05-1',
          attemptId: 'att-r05-1',
          policyRevision: 'd'.repeat(32),
          batchId: batch.batchId,
          name: batch.name,
          sizeBytes: batch.sizeBytes,
          sha256: batch.sha256,
          partsSha: batch.partsSha
        });
        const stored = await artStore.publishVerifiedLargeArtifact(
          {
            taskId: 'task-r05-1',
            deviceId: 'dev-r05',
            sessionId: 'sess-r05-1',
            attemptId: 'att-r05-1',
            policyRevision: 'd'.repeat(32),
            batchId: batch.batchId,
            name: batch.name,
            sizeBytes: batch.sizeBytes,
            sha256: batch.sha256,
            partsSha: batch.partsSha
          },
          keyR05,
          batch.readPart,
          () => true
        );
        assertMod.strictEqual(stored.sha256, expectedHash);
        batch.onCommitted?.({
          taskId: 'task-r05-1',
          deviceId: 'dev-r05',
          sessionId: 'sess-r05-1',
          attemptId: 'att-r05-1',
          policyRevision: 'd'.repeat(32),
          key: keyR05,
          artifactIds: [stored.id]
        });
        assertMod.strictEqual(
          fsMod.existsSync(pathMod.join(realSpoolDir, batch.batchId)),
          false,
          'Spool should release cleanly after verified commit'
        );
      } else {
        await assertMod.rejects(
          () => executeStagedLargeToolchainProfile(fakeTask.payload, policy, controlledExecutor, LARGE_ARTIFACT_CLOUD_MAX_BYTES),
          /LOCAL_EXECUTION_RUNTIME_BLOCKED/
        );
      }

      // Git Network native binding fail-closed check: rejects insecure HTTP URL and never leaks credentials
      assertMod.throws(
        () =>
          createStagedGitNetworkBinding(
            {
              projectId: 'proj-git',
              root: repoRoot,
              protectedFenceDirectory: fenceDir,
              approvedTargets: ['main'],
              approvedPaths: ['.']
            },
            {
              projectId: 'proj-git',
              remotes: [
                {
                  id: 'origin',
                  url: 'http://insecure.example.invalid/repo.git',
                  approvedBranches: ['main'],
                  operations: ['fetch']
                }
              ]
            },
            {
              getCredential: () => 'SECRET_TOKEN_SHOULD_NOT_LEAK'
            }
          ),
        (err: any) => {
          const msg = String(err?.message || err);
          assertMod.ok(!msg.includes('SECRET_TOKEN_SHOULD_NOT_LEAK'));
          return true;
        }
      );
      passed++;
    } catch (err) {
      failed++;
      console.error('R05 controlled binding test failed:', err);
    }

    // Test R06: Durable Artifact Retry Integrity (metadata-only, payload tamper, restart, lost ACK replay)
    try {
      const r06Root = pathMod.join(root, 'r06');
      const artDir = pathMod.join(r06Root, 'artifacts');
      const recvDir = pathMod.join(r06Root, 'receiver');
      const storeTaskDir = pathMod.join(r06Root, 'tasks-store');
      const spoolFile = pathMod.join(r06Root, 'agent-spool.bin');
      fsMod.mkdirSync(r06Root, { recursive: true });

      const { buf: payload, sha256, parts, partsSha } = makeLargeSample(0x61);
      fsMod.writeFileSync(spoolFile, payload);

      const tStore = new TaskStore(storeTaskDir);
      tStore.setStagedDispatchGuard(() => true);
      const taskId = `task-staged-${'e'.repeat(64)}`;
      const policyRevision = '1'.repeat(32);
      const deviceId = 'dev-r06-1';
      const sessionId = 'sess-r06-1';
      const task = tStore.createTask(
        {
          taskId,
          backend: 'local',
          capability: 'local:build_project',
          payload: { projectId: 'proj-r06', profileId: 'npm_build' },
          targetDeviceId: deviceId,
          metadata: { executionAdmission: { sessionId, policyRevision } }
        },
        { approved: ['bundle.bin'], actorId: 'actor-r06', artifactMode: 'large-v1', maxArtifactBytes: LARGE_ARTIFACT_CLOUD_MAX_BYTES }
      );
      const claimed = tStore.claimTaskById(task.taskId, deviceId, 60000, sessionId, policyRevision, false, true);
      assertMod.ok(claimed && claimed.activeAttemptId, 'Claimed large-v1 task should create active attempt');
      assertMod.strictEqual(tStore.startTask(task.taskId, deviceId, sessionId), true);
      const attemptId = claimed.activeAttemptId!;

      const artStore1 = new ArtifactStore(artDir);
      const receiver = new FileLargeArtifactReceiver(recvDir);
      const identity = { taskId, deviceId, sessionId, attemptId, policyRevision };
      const batchId = `large-${'a'.repeat(32)}`;
      const coord = new LargeArtifactTransferCoordinator(
        tStore as any,
        receiver,
        () => true,
        undefined,
        artStore1
      );

      const beginRes = await coord.begin(
        identity,
        {
          batchId,
          name: 'bundle.bin',
          sizeBytes: payload.byteLength,
          sha256,
          partsSha
        },
        () => true
      );
      for (let i = 0; i < parts.length; i++) {
        await coord.put(identity, beginRes.key, i, parts[i], () => true);
      }

      const committed = await coord.finishAndCommit(identity, beginRes.key, () => true);
      assertMod.strictEqual(committed.cleanupPending, false);
      const committedArtId = committed.receipt.artifactIds[0];
      assertMod.strictEqual(committedArtId, largeArtifactId(beginRes.key));

      // Intact lost-ACK replay succeeds cleanly
      const replayOk = await coord.finishAndCommit(identity, beginRes.key, () => true);
      assertMod.strictEqual(replayOk.receipt.artifactIds[0], committedArtId);

      // 1. Metadata-only (delete stored payload file, keep metadata.json) -> replay & retry fail, agent spool untouched!
      const storedMeta = artStore1.getArtifactMetadata(committedArtId);
      assertMod.ok(storedMeta && storedMeta.storedPath);
      fsMod.unlinkSync(storedMeta.storedPath);

      await assertMod.rejects(
        () => coord.finishAndCommit(identity, beginRes.key, () => true),
        /LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED/
      );
      const artStoreRestart = new ArtifactStore(artDir);
      await assertMod.rejects(
        () =>
          artStoreRestart.publishVerifiedLargeArtifact(
            {
              taskId,
              deviceId,
              sessionId,
              attemptId,
              policyRevision,
              batchId,
              name: 'bundle.bin',
              sizeBytes: payload.byteLength,
              sha256,
              partsSha
            },
            beginRes.key,
            async (idx: number) => parts[idx],
            () => true
          ),
        /LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED/
      );
      assertMod.strictEqual(fsMod.existsSync(spoolFile), true, 'Agent spool preserved on missing payload');

      // 2. Payload tamper -> restart ArtifactStore -> verify & finishAndCommit fail closed
      const tampered = Buffer.from(payload);
      tampered[0] ^= 0xff;
      fsMod.writeFileSync(storedMeta.storedPath, tampered);
      const artStoreTamper = new ArtifactStore(artDir);
      assertMod.throws(
        () => artStoreTamper.verifyLocalVerifiedArtifact(committedArtId),
        /LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED/
      );
      const coordTamper = new LargeArtifactTransferCoordinator(
        tStore as any,
        receiver,
        () => true,
        undefined,
        artStoreTamper
      );
      await assertMod.rejects(
        () => coordTamper.finishAndCommit(identity, beginRes.key, () => true),
        /LARGE_ARTIFACT_PAYLOAD_INTEGRITY_FAILED/
      );
      assertMod.strictEqual(fsMod.existsSync(spoolFile), true, 'Agent spool preserved on payload tamper');
      passed++;
    } catch (err) {
      failed++;
      console.error('R06 retry integrity test failed:', err);
    }
  } finally {
    try { fsMod.rmSync(root, { recursive: true, force: true }); } catch {}
  }

  return { passed, failed };
}
