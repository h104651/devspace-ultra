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

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devspace-large-e2e-'));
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

  return { passed, failed };
}
