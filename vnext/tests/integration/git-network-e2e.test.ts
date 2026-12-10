import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { AddressInfo } from 'net';
import { GatewayServer } from '../../src/gateway/server';
import { LocalAgentClient } from '../../src/local-agent/client';

const { executeGitNetworkIntent } = require('../../scripts/execute-git-network');
const { bindStagedGitNetworkBroker } = require('../../scripts/native-staged-git-network');
const { createIsolatedTestPinnedGitHttpsTransport, publicBrokerIPv4 } = require('../../scripts/git-https-transport');
const { parseGitNetworkIntent, validateGitNetworkEndpoint } = require('../../scripts/plan-git-network');

function findGitExe(): string {
  if (process.platform !== 'win32') {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return 'git';
  }
  const candidates = [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe'
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'git.exe';
}

function findOpenSslExe(): string {
  if (process.platform !== 'win32') {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return 'openssl';
  }
  const candidates = [
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\clangarm64\\bin\\openssl.exe'
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('OPENSSL_UNAVAILABLE');
}

function httpRequest(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers || {}
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function pktLine(text: string): Buffer {
  const len = Buffer.byteLength(text, 'utf8') + 4;
  return Buffer.concat([Buffer.from(len.toString(16).padStart(4, '0'), 'ascii'), Buffer.from(text, 'utf8')]);
}

function createIsolatedSmartHttpServer(gitExe: string, bareDir: string, expectedUser: string, expectedToken: string, certPem: string, keyPem: string) {
  const expectedAuth = 'Basic ' + Buffer.from(`${expectedUser}:${expectedToken}`, 'utf8').toString('base64');
  let forceHangNext = false;
  let requestCount = 0;

  const server = https.createServer({ cert: certPem, key: keyPem, minVersion: 'TLSv1.2' }, (req, res) => {
    requestCount++;
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' });
      res.end('Unauthorized');
      return;
    }
    if (forceHangNext) {
      // Simulate stalled upstream network until socket closes / client cancels
      return;
    }
    const parsed = new URL(req.url || '/', 'https://git.example.test');
    if (req.method === 'GET' && parsed.pathname === '/org/repo.git/info/refs') {
      const service = parsed.searchParams.get('service');
      if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
        res.writeHead(403);
        res.end('Unsupported service');
        return;
      }
      const subCmd = service.replace('git-', '');
      const refsOut = execFileSync(gitExe, [subCmd, '--stateless-rpc', '--advertise-refs', bareDir]);
      const header = Buffer.concat([pktLine(`# service=${service}\n`), Buffer.from('0000', 'ascii')]);
      res.writeHead(200, {
        'Content-Type': `application/x-${service}-advertisement`,
        'Cache-Control': 'no-cache'
      });
      res.end(Buffer.concat([header, refsOut]));
      return;
    }
    if (req.method === 'POST' && (parsed.pathname === '/org/repo.git/git-upload-pack' || parsed.pathname === '/org/repo.git/git-receive-pack')) {
      const service = parsed.pathname.endsWith('git-upload-pack') ? 'git-upload-pack' : 'git-receive-pack';
      const subCmd = service.replace('git-', '');
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const out = execFileSync(gitExe, [subCmd, '--stateless-rpc', bareDir], { input: body });
        res.writeHead(200, { 'Content-Type': `application/x-${service}-result` });
        res.end(out);
      });
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  return {
    server,
    setHang(hang: boolean) { forceHangNext = hang; },
    getRequestCount() { return requestCount; }
  };
}

function createTestGitBranchAdapter(gitExe: string, workDir: string, emptyHooksDir: string, approvedTargets: string[], approvedPaths: string[]) {
  let leaseDisposition: 'release' | 'quarantine' | undefined;
  let quarantined = false;
  return {
    wasQuarantined() { return quarantined; },
    getLastDisposition() { return leaseDisposition; },
    async acquire(_projectId: string) {
      if (quarantined) throw new Error('GIT_MUTATION_FENCE_HELD');
      return {
        approvedTargets,
        emptyHooksDirectory: emptyHooksDir,
        indexWorkspace: { root: workDir, approvedPaths },
        async query(args: readonly string[]) {
          return execFileSync(gitExe, [...args], {
            cwd: workDir,
            encoding: 'utf8',
            env: {
              ...process.env,
              GIT_TERMINAL_PROMPT: '0',
              GIT_CONFIG_NOSYSTEM: '1'
            }
          });
        },
        async finish(disposition?: 'release' | 'quarantine') {
          leaseDisposition = disposition;
          if (disposition === 'quarantine') quarantined = true;
        }
      };
    }
  };
}

export async function runGitNetworkE2ETests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  const gitExe = findGitExe();
  const opensslExe = findOpenSslExe();
  // Canonicalize only the newly-created trusted fixture root; do not relax Agent admission.
  const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'devspace-gitnet-e2e-')));

  const bareRepo = path.join(tmpRoot, 'remote-bare.git');
  const seedWork = path.join(tmpRoot, 'seed-work');
  const localWork = path.join(tmpRoot, 'local-work');
  const emptyHooks = path.join(tmpRoot, 'empty-hooks');
  const tlsDir = path.join(tmpRoot, 'tls');
  const gatewayStorage = path.join(tmpRoot, 'gateway-storage');
  const runnerDir = path.join(tmpRoot, 'runner');
  fs.mkdirSync(emptyHooks, { recursive: true });
  fs.mkdirSync(tlsDir, { recursive: true });
  fs.mkdirSync(runnerDir, { recursive: true });

  // Create dummy WindowsJobRunner.exe so LocalAgentClient configuration checks match format on Windows,
  // while keeping our adapter test direct without touching host DACLs or AppContainer SIDs on temp dirs.
  const dummyJobRunner = path.join(runnerDir, 'WindowsJobRunner.exe');
  fs.writeFileSync(dummyJobRunner, 'MZ');

  let smartServer: ReturnType<typeof createIsolatedSmartHttpServer> | undefined;
  let gateway: GatewayServer | undefined;
  let agent: LocalAgentClient | undefined;

  try {
    // 1. Generate ephemeral TLS cert for git.example.test
    const keyPath = path.join(tlsDir, 'server.key');
    const certPath = path.join(tlsDir, 'server.crt');
    const extCfgPath = path.join(tlsDir, 'openssl.cnf');
    fs.writeFileSync(extCfgPath, [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_req',
      'prompt = no',
      '[dn]',
      'CN = git.example.test',
      '[v3_req]',
      'subjectAltName = DNS:git.example.test'
    ].join('\n'));
    execFileSync(opensslExe, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-config', extCfgPath
    ], { stdio: 'ignore' });
    const certPem = fs.readFileSync(certPath, 'utf8');
    const keyPem = fs.readFileSync(keyPath, 'utf8');

    // 2. Initialize isolated bare repository + seed & local working clones
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'DevSpace Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'DevSpace Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1'
    };
    const runGit = (cwd: string, args: string[]) => execFileSync(gitExe, args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();

    fs.mkdirSync(bareRepo, { recursive: true });
    runGit(bareRepo, ['init', '--bare', '--initial-branch=main']);
    runGit(tmpRoot, ['clone', bareRepo, seedWork]);
    fs.writeFileSync(path.join(seedWork, 'README.md'), 'init\n');
    runGit(seedWork, ['add', 'README.md']);
    runGit(seedWork, ['commit', '-m', 'c0']);
    runGit(seedWork, ['branch', '-M', 'main']);
    runGit(seedWork, ['push', 'origin', 'main']);
    runGit(seedWork, ['checkout', '-b', 'feat/net-test']);
    fs.writeFileSync(path.join(seedWork, 'feature.txt'), 'v1\n');
    runGit(seedWork, ['add', 'feature.txt']);
    runGit(seedWork, ['commit', '-m', 'c1']);
    const c1 = runGit(seedWork, ['rev-parse', 'HEAD']);
    runGit(seedWork, ['push', 'origin', 'feat/net-test']);

    runGit(tmpRoot, ['clone', '--no-hardlinks', '--branch', 'feat/net-test', bareRepo, localWork]);
    // Staged repos explicitly forbid local remote/branch/helper config entries in .git/config
    try { runGit(localWork, ['config', '--remove-section', 'remote.origin']); } catch {}
    try { runGit(localWork, ['config', '--remove-section', 'branch.feat/net-test']); } catch {}
    assert.strictEqual(runGit(localWork, ['rev-parse', 'HEAD']), c1);

    // Advance remote bare repo to c2 via seedWork
    fs.writeFileSync(path.join(seedWork, 'feature.txt'), 'v2\n');
    runGit(seedWork, ['add', 'feature.txt']);
    runGit(seedWork, ['commit', '-m', 'c2']);
    const c2 = runGit(seedWork, ['rev-parse', 'HEAD']);
    runGit(seedWork, ['push', 'origin', 'feat/net-test']);
    assert.notStrictEqual(c1, c2);

    // 3. Start isolated TLS Smart-HTTP server
    const secretUser = 'bot-user';
    const secretToken = 'isolated-secret-tok-123';
    smartServer = createIsolatedSmartHttpServer(gitExe, bareRepo, secretUser, secretToken, certPem, keyPem);
    await new Promise<void>(resolve => smartServer!.server.listen(0, '127.0.0.1', resolve));
    const tlsPort = (smartServer.server.address() as AddressInfo).port;
    const remoteUrl = 'https://git.example.test/org/repo.git';
    const netPolicy = {
      projectId: 'proj-gitnet',
      remotes: [{
        id: 'origin',
        url: remoteUrl,
        approvedBranches: ['feat/net-test'],
        operations: ['git_fetch', 'git_pull_ff', 'git_push'] as const
      }]
    };
    const credProvider = {
      async getCredential() {
        return { username: secretUser, token: secretToken };
      }
    };
    const tlsTarget = { address: '127.0.0.1', port: tlsPort, ca: certPem };

    const execGitBrokerOp = async (intent: any, signal?: AbortSignal, adapterOverride?: any) => {
      const adapter = adapterOverride || createTestGitBranchAdapter(gitExe, localWork, emptyHooks, ['feat/net-test'], ['README.md', 'feature.txt']);
      const transport = createIsolatedTestPinnedGitHttpsTransport(intent, netPolicy, credProvider, tlsTarget, signal);
      const broker = bindStagedGitNetworkBroker(intent, netPolicy, adapter, transport);
      return executeGitNetworkIntent(intent, broker, signal);
    };

    // Negative check: production IPv4 filter blocks loopback & bad URLs rejected
    assert.strictEqual(publicBrokerIPv4('127.0.0.1'), false);
    assert.throws(() => validateGitNetworkEndpoint('http://git.example.test/org/repo.git'), /GIT_NETWORK_ENDPOINT_DENIED/);
    assert.throws(() => validateGitNetworkEndpoint('https://127.0.0.1/org/repo.git'), /GIT_NETWORK_ENDPOINT_DENIED/);
    assert.throws(() => parseGitNetworkIntent({
      projectId: 'proj-gitnet', operation: 'git_push', remoteId: 'origin', branch: 'main',
      expectedLocalHead: c1, expectedRemoteHead: c2
    }), /GIT_NETWORK_INTENT_DENIED/);
    passed++;

    // 4. Test GIT_FETCH over real TLS Smart-HTTP + pack validation
    const fetchResult = await execGitBrokerOp({
      projectId: 'proj-gitnet',
      operation: 'git_fetch',
      remoteId: 'origin',
      branch: 'feat/net-test',
      expectedLocalHead: c1,
      expectedRemoteHead: c2
    });
    assert.deepStrictEqual(fetchResult, { operation: 'git_fetch', localHead: c1, remoteHead: c2 });
    assert.strictEqual(runGit(localWork, ['rev-parse', 'HEAD']), c1, 'Fetch must not move local HEAD');
    assert.strictEqual(runGit(localWork, ['cat-file', '-t', c2]), 'commit', 'Fetched commit c2 must exist in local ODB');
    passed++;

    // 5. Test GIT_PULL_FF over real TLS Smart-HTTP + ancestry verification
    const pullResult = await execGitBrokerOp({
      projectId: 'proj-gitnet',
      operation: 'git_pull_ff',
      remoteId: 'origin',
      branch: 'feat/net-test',
      expectedLocalHead: c1,
      expectedRemoteHead: c2
    });
    assert.deepStrictEqual(pullResult, { operation: 'git_pull_ff', localHead: c2, remoteHead: c2 });
    assert.strictEqual(runGit(localWork, ['rev-parse', 'HEAD']), c2, 'FF pull must advance local HEAD to c2');
    passed++;

    // 6. Test approved feature-branch GIT_PUSH over real TLS Smart-HTTP CAS
    fs.writeFileSync(path.join(localWork, 'feature.txt'), 'v3-from-agent\n');
    runGit(localWork, ['add', 'feature.txt']);
    runGit(localWork, ['commit', '-m', 'c3']);
    const c3 = runGit(localWork, ['rev-parse', 'HEAD']);

    const pushResult = await execGitBrokerOp({
      projectId: 'proj-gitnet',
      operation: 'git_push',
      remoteId: 'origin',
      branch: 'feat/net-test',
      expectedLocalHead: c3,
      expectedRemoteHead: c2
    });
    assert.deepStrictEqual(pushResult, { operation: 'git_push', localHead: c3, remoteHead: c3 });
    assert.strictEqual(runGit(bareRepo, ['rev-parse', 'refs/heads/feat/net-test']), c3, 'Remote bare branch must update via CAS to c3');
    passed++;

    // 7. Negative: Non-FF / Force push / Stale remote SHA rejected + Cancellation quarantines lease
    fs.writeFileSync(path.join(seedWork, 'feature.txt'), 'v4-competing-push\n');
    runGit(seedWork, ['add', 'feature.txt']);
    runGit(seedWork, ['commit', '-m', 'c4-diverged']);
    const c4 = runGit(seedWork, ['rev-parse', 'HEAD']);
    runGit(seedWork, ['push', '-f', 'origin', 'feat/net-test']);
    assert.strictEqual(runGit(bareRepo, ['rev-parse', 'refs/heads/feat/net-test']), c4);

    let divergeErr = '';
    try {
      await execGitBrokerOp({
        projectId: 'proj-gitnet',
        operation: 'git_push',
        remoteId: 'origin',
        branch: 'feat/net-test',
        expectedLocalHead: c3,
        expectedRemoteHead: c4 // non-FF because c4 is not ancestor of c3!
      });
    } catch (e: any) {
      divergeErr = e.message;
    }
    assert.ok(divergeErr.includes('GIT_NETWORK_NOT_FAST_FORWARD') || divergeErr.includes('GIT_HTTPS'), `Expected non-FF rejection, got ${divergeErr}`);
    assert.strictEqual(runGit(bareRepo, ['rev-parse', 'refs/heads/feat/net-test']), c4, 'Force/non-FF must never alter remote');

    // Cancellation while remote request hangs -> quarantine fence!
    const adapterForCancel = createTestGitBranchAdapter(gitExe, localWork, emptyHooks, ['feat/net-test'], ['README.md', 'feature.txt']);
    const ac = new AbortController();
    smartServer.setHang(true);
    setTimeout(() => ac.abort(), 120);
    let cancelErr = '';
    try {
      await execGitBrokerOp({
        projectId: 'proj-gitnet',
        operation: 'git_fetch',
        remoteId: 'origin',
        branch: 'feat/net-test',
        expectedLocalHead: c3,
        expectedRemoteHead: c4
      }, ac.signal, adapterForCancel);
    } catch (e: any) {
      cancelErr = e.message;
    }
    smartServer.setHang(false);
    assert.strictEqual(cancelErr, 'GIT_NETWORK_CANCELLED');
    assert.strictEqual(adapterForCancel.wasQuarantined(), true, 'Cancelled/uncertain network operation must quarantine lease');
    passed += 2;

    // The broker/TLS/CAS assertions above are portable and always run.
    // The native Agent advertises Git Network on Windows only. Do not spoof
    // process.platform or relax production gating to make Linux CI pass.
    // Both hosted Windows jobs require the complete 9-case suite separately.
    if (process.platform !== 'win32') {
      console.log('GIT_NETWORK_WINDOWS_AGENT_E2E BLOCKED_NON_WINDOWS (3 cases; required by Windows CI)');
      return { passed, failed };
    }

    // 8. Full Gateway + MCP local_git_network + LocalAgentClient WS + GIT_NETWORK_COMPLETE / GIT_NETWORK_ACK E2E
    const actorId = 'client_gitnet_1';
    const netDeviceId = 'dev_gitnet_1';
    const validSid = 'S-1-15-2-1-2-3-4-5-6-7';
    const gitNetRule = {
      actorId,
      targetDeviceId: netDeviceId,
      projectId: 'proj-gitnet',
      remotes: [{ id: 'origin', branches: ['feat/net-test'], operations: ['git_fetch', 'git_pull_ff', 'git_push'] as const }]
    };

    gateway = new GatewayServer({
      port: 0,
      host: '127.0.0.1',
      storageDir: gatewayStorage,
      masterSecret: 'git-network-e2e-master-secret-32c!!',
      stagedGitNetworkRules: [gitNetRule]
    });
    await gateway.start();
    const port = (gateway.httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Verify registerDevice rejects local:git:network and local:git_network (not in ALLOWED_DEVICE_SCOPES)
    assert.throws(() => {
      gateway!.authManager.registerDevice('Bad Device', 'windows', ['local:git:network']);
    }, /INVALID_DEVICE_SCOPE/);
    assert.throws(() => {
      gateway!.authManager.registerDevice('Bad Device', 'windows', ['local:git_network']);
    }, /INVALID_DEVICE_SCOPE/);

    // Provision dedicated isolated network worker device record & scoped token out-of-band
    const devTokenGen = gateway.authManager.generateToken(netDeviceId, 'device', ['local:git_network', 'local:git:network']);
    const devToken = devTokenGen.token;
    gateway.authManager.hydrateDevices([{
      deviceId: netDeviceId,
      name: 'GitNet Worker',
      platform: 'windows',
      status: 'offline',
      capabilities: ['local:git_network'],
      tokenHash: (gateway.authManager as any).hashToken(devToken),
      activeTokenId: devTokenGen.payload.tokenId,
      registeredAt: Date.now()
    }]);
    const clientToken = gateway.authManager.generateToken(actorId, 'client', ['tasks:submit', 'tasks:read', 'local:git:network']).token;

    // Seed an identical clean branch state where remote advanced from c5 -> c6 for full Gateway E2E fetch + uncertain drop test
    fs.writeFileSync(path.join(seedWork, 'feature.txt'), 'v5\n');
    runGit(seedWork, ['add', 'feature.txt']);
    runGit(seedWork, ['commit', '-m', 'c5']);
    const c5 = runGit(seedWork, ['rev-parse', 'HEAD']);
    runGit(seedWork, ['push', '-f', 'origin', 'feat/net-test']);
    runGit(localWork, ['fetch', bareRepo, 'feat/net-test']);
    runGit(localWork, ['reset', '--hard', c5]);
    fs.writeFileSync(path.join(seedWork, 'feature.txt'), 'v6\n');
    runGit(seedWork, ['add', 'feature.txt']);
    runGit(seedWork, ['commit', '-m', 'c6']);
    const c6 = runGit(seedWork, ['rev-parse', 'HEAD']);
    runGit(seedWork, ['push', 'origin', 'feat/net-test']);

    let shouldDropAck = false;
    agent = new LocalAgentClient({
      gatewayUrl: `ws://127.0.0.1:${port}/ws/agent`,
      deviceId: netDeviceId,
      token: devToken,
      windowsJobRunnerPath: dummyJobRunner,
      windowsAppContainerSid: validSid,
      projects: [{
        projectId: 'proj-gitnet',
        root: localWork,
        enabled: true,
        permissions: { read: true, write: false, test: false, build: false, hostExecution: true }
      }],
      pollIntervalMs: 40,
      heartbeatIntervalMs: 100,
      stagedGitNetworkBinding: {
        projectId: 'proj-gitnet',
        root: fs.realpathSync.native(localWork),
        async execute(_executor, payload, signal) {
          if (shouldDropAck) {
            throw new Error('GIT_NETWORK_CANCELLED');
          }
          return execGitBrokerOp(payload, signal);
        }
      }
    });
    agent.start();

    let regAgent: any;
    for (let i = 0; i < 40; i++) {
      const list = gateway.connectionManager.getConnectedAgents({ healthyOnly: true });
      if (list.length === 1) { regAgent = list[0]; break; }
      await new Promise(r => setTimeout(r, 40));
    }
    assert.ok(
      regAgent && regAgent.supportsGitNetwork === true,
      `Dedicated Git network agent must negotiate supportsGitNetwork: ${JSON.stringify({
        caps: regAgent?.capabilities,
        policyRev: regAgent?.executionPolicyRevision,
        supportsGitNetwork: regAgent?.supportsGitNetwork,
        allowsDevice: gateway.taskRouter.allowsStagedGitNetworkDevice(netDeviceId)
      })}`
    );
    assert.deepStrictEqual(regAgent.capabilities, ['local:git_network']);

    // Submit fetch via MCP local_git_network
    const mcpFetch = await httpRequest(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'gitnet-fetch-1',
        method: 'tools/call',
        params: {
          name: 'local_git_network',
          arguments: {
            targetDeviceId: netDeviceId,
            clientRequestId: 'req-gitnet-fetch-1',
            intent: {
              projectId: 'proj-gitnet',
              operation: 'git_fetch',
              remoteId: 'origin',
              branch: 'feat/net-test',
              expectedLocalHead: c5,
              expectedRemoteHead: c6
            }
          }
        }
      })
    });
    assert.strictEqual(mcpFetch.status, 200);
    const taskId = JSON.parse(JSON.parse(mcpFetch.body.toString('utf8')).result.content[0].text).taskId;

    let task: any;
    for (let i = 0; i < 80; i++) {
      task = gateway.taskStore.getTask(taskId);
      if (task?.status === 'succeeded' || task?.status === 'failed') break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.strictEqual(task.status, 'succeeded');
    assert.deepStrictEqual(task.result, { operation: 'git_fetch', localHead: c5, remoteHead: c6 });

    // Same-attempt GIT_NETWORK_ACK replay must succeed idempotently
    assert.strictEqual(gateway.taskStore.completeStagedGitNetwork(
      taskId, task.result, netDeviceId, regAgent.sessionId, regAgent.executionPolicyRevision, task.attempts[0].id
    ), true);

    // Credential isolation proof: secret token never leaked into task/logs/audit
    const taskDump = JSON.stringify(task);
    assert.strictEqual(taskDump.includes(secretToken), false, 'Git credential must NEVER leak into durable task');
    passed += 2;

    // Uncertain operation quarantine: trigger failure inside active task -> retained as in-flight & blocks further submits
    shouldDropAck = true;
    const mcpQuarantine = await httpRequest(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'gitnet-quarantine-1',
        method: 'tools/call',
        params: {
          name: 'local_git_network',
          arguments: {
            targetDeviceId: netDeviceId,
            clientRequestId: 'req-gitnet-quarantine-1',
            intent: {
              projectId: 'proj-gitnet',
              operation: 'git_pull_ff',
              remoteId: 'origin',
              branch: 'feat/net-test',
              expectedLocalHead: c5,
              expectedRemoteHead: c6
            }
          }
        }
      })
    });
    const qTaskId = JSON.parse(JSON.parse(mcpQuarantine.body.toString('utf8')).result.content[0].text).taskId;
    for (let i = 0; i < 60; i++) {
      const qt = gateway.taskStore.getTask(qTaskId);
      if (qt && qt.status !== 'queued' && (agent as any).lastPolicyError) break;
      await new Promise(r => setTimeout(r, 50));
    }
    const qTask = gateway.taskStore.getTask(qTaskId);
    assert.notStrictEqual(qTask?.status, 'failed', 'Uncertain git_network failure must NOT mark normal failed');
    assert.notStrictEqual(qTask?.status, 'succeeded');
    assert.throws(() => {
      gateway!.taskRouter.submitStagedGitNetwork({
        targetDeviceId: netDeviceId,
        clientRequestId: 'req-gitnet-blocked-after-q',
        intent: {
          projectId: 'proj-gitnet',
          operation: 'git_fetch',
          remoteId: 'origin',
          branch: 'feat/net-test',
          expectedLocalHead: c5,
          expectedRemoteHead: c6
        }
      }, ['tasks:submit', 'local:git:network'], actorId);
    }, /STAGED_GIT_NETWORK_RECONCILIATION_REQUIRED/);
    passed++;
  } catch (err) {
    failed++;
    console.error('Git network E2E test error:', err);
  } finally {
    try { await agent?.stop({ timeoutMs: 1000 }); } catch {}
    try { await gateway?.stop(); } catch {}
    try { await new Promise<void>(r => smartServer?.server ? smartServer.server.close(() => r()) : r()); } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }

  return { passed, failed };
}
