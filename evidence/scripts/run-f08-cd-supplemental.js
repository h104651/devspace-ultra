const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');

const VNEXT_ROOT = path.resolve(process.env.DEVSPACE_VNEXT_ROOT || path.join(__dirname, '..', '..', 'vnext'));
const { GatewayServer } = require(path.join(VNEXT_ROOT, 'dist/gateway/server'));
const { LocalAgentClient } = require(path.join(VNEXT_ROOT, 'dist/local-agent/client'));
const { assertPrivateDirectory } = require(path.join(VNEXT_ROOT, 'scripts/windows/ipc-security'));
const { createSessionRecoveryBudget } = require(path.join(VNEXT_ROOT, 'scripts/windows/session-recovery-budget'));

const DAEMON_SCRIPT = path.join(VNEXT_ROOT, 'scripts/windows/agent-daemon.js');
const IPC_CONTROL_SCRIPT = path.join(VNEXT_ROOT, 'scripts/windows/ipc-control.js');
const MONITOR_SCRIPT = path.join(VNEXT_ROOT, 'scripts/windows/monitor-agent-health.js');
const ACL_PS1 = path.join(VNEXT_ROOT, 'scripts/windows/ipc-private-acl.ps1');
const PS51 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function runPs51(commandOrArgs, isFile = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
  env.PSModulePath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  if (isFile) args.push('-File', ...commandOrArgs);
  else args.push('-Command', commandOrArgs);
  return spawnSync(PS51, args, { env, encoding: 'utf8', windowsHide: true, timeout: 25000 });
}

function createIsolatedDirs(prefix) {
  const root = path.join(os.homedir(), prefix + crypto.randomBytes(8).toString('hex'));
  assertPrivateDirectory(root, true);
  const configDir = path.join(root, 'config');
  const logDir = path.join(root, 'logs');
  const homeDir = path.join(root, 'home');
  const lockDir = path.join(homeDir, '.devspace-ultra', 'agent-locks');
  const controlDir = path.join(homeDir, '.devspace-ultra', 'agent-control');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(lockDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  return { root, releaseDir: VNEXT_ROOT, configDir, logDir, homeDir, lockDir, controlDir, workspaceDir };
}

function buildEnv(dirs, extra = {}) {
  const overrides = {
    USERPROFILE: dirs.homeDir,
    HOME: dirs.homeDir,
    DEVSPACE_RELEASE_DIR: dirs.releaseDir,
    DEVSPACE_CONFIG_DIR: dirs.configDir,
    DEVSPACE_LOG_DIR: dirs.logDir,
    DEVSPACE_AGENT_LOCK_DIR: dirs.lockDir,
    DEVSPACE_AGENT_CONTROL_DIR: dirs.controlDir,
    ...extra
  };
  const keys = new Set(Object.keys(overrides).map(k => k.toUpperCase()));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !keys.has(k.toUpperCase()) && !/^(DEVSPACE_|AGENT_|GATEWAY_URL$)/i.test(k)));
  return { ...inherited, ...overrides };
}

async function waitFor(fn, timeoutMs = 60000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms`);
}

function invokeIpc(dirs, args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [IPC_CONTROL_SCRIPT, ...args, '--json'], { env: buildEnv(dirs), encoding: 'utf8', timeout: 60000, windowsHide: true }, (err, stdout) => {
      try {
        if (!stdout.trim()) return reject(err || new Error('Empty IPC output'));
        resolve({ code: err ? err.code : 0, data: JSON.parse(stdout.trim()) });
      } catch (e) { reject(e); }
    });
  });
}

function invokeMonitor(dirs) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [MONITOR_SCRIPT], { env: buildEnv(dirs), encoding: 'utf8', timeout: 60000, windowsHide: true }, (err, stdout) => {
      try {
        const code = err ? err.code : 0;
        resolve({ code, report: JSON.parse(stdout.trim()) });
      } catch (e) { reject(e); }
    });
  });
}

function deviceHash(deviceId) {
  return crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
}

function getProcessCmdLine(pid) {
  const res = runPs51(`(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`);
  return (res.stdout || '').trim();
}

function pidStillAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== 'ESRCH'; }
}

function recordedWorkerPids(dirs) {
  const pids = new Set();
  for (const [dir, suffix, key] of [[dirs.lockDir, '.lock', 'pid'], [dirs.controlDir, '.control.json', 'agentPid']]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(suffix)) continue;
        try {
          const val = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
          if (Number.isInteger(val[key]) && val[key] > 0 && val[key] !== process.pid) pids.add(val[key]);
        } catch {}
      }
    } catch {}
  }
  return [...pids];
}

async function cleanupDirs(dirs, spawned) {
  const workers = new Set(recordedWorkerPids(dirs));
  for (const d of spawned) {
    if (d.exitCode === null && d.signalCode === null) {
      try { d.kill('SIGTERM'); } catch {}
    }
  }
  for (const d of spawned) {
    if (d.exitCode === null && d.signalCode === null) {
      try { await waitFor(() => d.exitCode !== null || d.signalCode !== null, 15000); }
      catch { try { d.kill('SIGKILL'); } catch {}; await waitFor(() => d.exitCode !== null || d.signalCode !== null, 10000).catch(() => {}); }
    }
  }
  for (const p of recordedWorkerPids(dirs)) workers.add(p);
  await waitFor(() => [...workers].every(p => !pidStillAlive(p)), 30000).catch(() => {});
  await fs.promises.rm(dirs.root, { recursive: true, force: true, maxRetries: 25, retryDelay: 300 });
}

function dumpLogTail(dirs) {
  try {
    const lines = fs.readFileSync(path.join(dirs.logDir, 'agent-daemon.log'), 'utf8').split(/\r?\n/);
    console.error('[LOG_TAIL]\n' + lines.slice(-25).join('\n'));
  } catch {}
}

const results = [];
function record(id, name, status, detail) {
  results.push({ id, name, status, detail });
  console.log(`[${status}] ${id} ${name}: ${detail}`);
}

async function testAclPs51() {
  const dirs = createIsolatedDirs('dsu-f08c-acl-');
  try {
    const privDir = path.join(dirs.root, 'private-ipc');
    const createRes = runPs51([ACL_PS1, '-LiteralPath', privDir, '-Kind', 'Directory', '-Create'], true);
    assert.strictEqual(createRes.status, 0, createRes.stderr);

    const inspectScript = `
      $acl = Get-Acl -LiteralPath '${privDir.replace(/'/g, "''")}'
      $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
      $sids = @($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }) | Sort-Object -Unique
      [PSCustomObject]@{ psVersion=$PSVersionTable.PSVersion.ToString(); protected=$acl.AreAccessRulesProtected; ownerMatches=($owner -eq $me); sids=$sids } | ConvertTo-Json -Compress
    `;
    const inspect = runPs51(inspectScript);
    assert.strictEqual(inspect.status, 0, inspect.stderr);
    const aclInfo = JSON.parse(inspect.stdout.trim());
    assert.ok(aclInfo.psVersion.startsWith('5.1.'), `Expected PS 5.1, got ${aclInfo.psVersion}`);
    assert.strictEqual(aclInfo.protected, true);
    assert.strictEqual(aclInfo.ownerMatches, true);
    const allowedSet = new Set([aclInfo.sids.find(s => s.startsWith('S-1-5-21-')), 'S-1-5-18', 'S-1-5-32-544']);
    for (const sid of aclInfo.sids) assert.ok(allowedSet.has(sid), `Unexpected SID in DACL: ${sid}`);

    const unprotDir = path.join(dirs.root, 'unprotected');
    fs.mkdirSync(unprotDir);
    const fail1 = runPs51([ACL_PS1, '-LiteralPath', unprotDir, '-Kind', 'Directory'], true);
    assert.notStrictEqual(fail1.status, 0);

    const tamperRes = runPs51(`
      $p = '${privDir.replace(/'/g, "''")}'
      $acl = Get-Acl -LiteralPath $p
      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'), 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.AddAccessRule($rule)
      Set-Acl -LiteralPath $p -AclObject $acl
    `);
    assert.strictEqual(tamperRes.status, 0, tamperRes.stderr);
    const fail2 = runPs51([ACL_PS1, '-LiteralPath', privDir, '-Kind', 'Directory'], true);
    assert.notStrictEqual(fail2.status, 0);

    const targetDir = path.join(dirs.root, 'junc-target');
    const juncDir = path.join(dirs.root, 'junc-link');
    fs.mkdirSync(targetDir);
    const mkJunc = runPs51(`New-Item -ItemType Junction -Path '${juncDir.replace(/'/g, "''")}' -Target '${targetDir.replace(/'/g, "''")}' | Out-Null`);
    assert.strictEqual(mkJunc.status, 0, mkJunc.stderr);
    const fail3 = runPs51([ACL_PS1, '-LiteralPath', juncDir, '-Kind', 'Directory'], true);
    assert.notStrictEqual(fail3.status, 0);

    record('F08-C-ACL', 'Windows PowerShell 5.1 Private IPC ACL & Fail-Closed', 'PASS', `PS=${aclInfo.psVersion}, protected=${aclInfo.protected}, sids=${aclInfo.sids.join(',')}, negativeChecks=3/3`);
  } finally {
    await fs.promises.rm(dirs.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function testDuplicateSessionLoopback() {
  const dirs = createIsolatedDirs('dsu-f08c-dup-');
  const port = 31500 + Math.floor(Math.random() * 500);
  const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'dup-test-master-secret-32-chars-min!' });
  let c1, c2;
  try {
    await server.start();
    const reg = server.authManager.registerDevice('DupTest', 'windows', ['local:read'], 'dup-loopback-dev');
    c1 = new LocalAgentClient({ gatewayUrl: `ws://127.0.0.1:${port}/ws/agent`, deviceId: reg.deviceId, token: reg.token });
    c1.start();
    await waitFor(() => server.connectionManager.getConnectedAgents().length === 1, 20000);

    let rejectedReason = null;
    c2 = new LocalAgentClient({
      gatewayUrl: `ws://127.0.0.1:${port}/ws/agent`,
      deviceId: reg.deviceId,
      token: reg.token,
      onPolicyRejected: (r) => { rejectedReason = r; }
    });
    c2.start();
    await waitFor(() => rejectedReason !== null, 20000);
    assert.strictEqual(server.connectionManager.getConnectedAgents().length, 1);
    assert.strictEqual(server.authManager.getDevice(reg.deviceId).status, 'online');
    record('F08-C-DUP', 'Loopback Duplicate Session Rejection', 'PASS', `Incumbent remained online; duplicate rejected with: ${rejectedReason}`);
  } finally {
    await c1?.stop().catch(() => {});
    await c2?.stop().catch(() => {});
    for (const a of server.connectionManager.getConnectedAgents()) { try { a.socket.terminate(); } catch {} }
    await server.stop().catch(() => {});
    await fs.promises.rm(dirs.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function testRecoveryBudgetCrossProcess() {
  const dirs = createIsolatedDirs('dsu-f08d-rec-');
  const port = 32000 + Math.floor(Math.random() * 500);
  const storageDir = path.join(dirs.root, 'gw');
  const server = new GatewayServer({ port, host: '127.0.0.1', storageDir, masterSecret: 'rec-test-master-secret-32-chars-min!' });
  const spawned = [];
  const mutationLog = path.join(dirs.workspaceDir, 'mutation-count.log');

  try {
    await server.start();
    const reg = server.authManager.registerDevice('Recovery CrossProc', 'windows', ['local:read', 'local:write', 'local:exec'], 'f08d-rec-dev');
    const hash = deviceHash(reg.deviceId);
    const recoveryPath = path.join(dirs.controlDir, `${hash}.session-recovery.json`);
    const healthPath = path.join(dirs.controlDir, `${hash}.health.json`);
    const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);

    fs.writeFileSync(path.join(dirs.configDir, 'projects.json'), JSON.stringify({
      projects: [{
        projectId: 'mut-proj',
        displayName: 'Mut Proj',
        root: dirs.workspaceDir,
        permissions: { read: true, write: true, test: false, build: true, hostExecution: true },
        commands: {
          build: {
            inc: { executable: process.execPath, args: ['-e', `require('fs').appendFileSync(${JSON.stringify(mutationLog)}, 'ran\\n');`] }
          }
        }
      }]
    }));
    fs.writeFileSync(path.join(dirs.configDir, '.env'), [
      `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent`,
      `AGENT_ID=${reg.deviceId}`,
      `AGENT_TOKEN=${reg.token}`,
      `LOCAL_PROJECTS_CONFIG=projects.json`
    ].join('\n'));

    const spawnDaemon = (extraEnv = {}) => {
      const d = spawn(process.execPath, [DAEMON_SCRIPT], { env: buildEnv(dirs, extraEnv), stdio: 'ignore', windowsHide: true });
      spawned.push(d);
      return d;
    };

    // --- Step 1: Real Daemon #1 + Real Worker #1 -> mutation once + 1st fence (60s real clock) ---
    const d1 = spawnDaemon();
    await waitFor(() => server.connectionManager.getConnectedAgents().length === 1 && fs.existsSync(controlPath), 60000);
    const sub = await server.taskRouter.routeTaskSubmit(
      { backend: 'local', capability: 'local:build_project', targetDeviceId: reg.deviceId, payload: { projectId: 'mut-proj', commandId: 'inc' } },
      ['admin'], 'f08d-tester'
    );
    await waitFor(() => {
      const t = server.taskStore.getTask(sub.taskId);
      return t && t.status === 'succeeded';
    }, 30000);
    assert.strictEqual(fs.readFileSync(mutationLog, 'utf8').trim().split(/\r?\n/).length, 1);

    server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');
    await waitFor(() => fs.existsSync(recoveryPath), 30000);
    const rec1 = JSON.parse(fs.readFileSync(recoveryPath, 'utf8'));
    assert.strictEqual(rec1.version, 1);
    assert.strictEqual(rec1.count, 1);
    const delta1 = rec1.notBefore - Date.now();
    assert.ok(delta1 > 40000 && delta1 <= 65000, `Expected ~60s delay, got ${delta1}ms`);
    assert.strictEqual(fs.readdirSync(dirs.controlDir).filter(f => f.endsWith('.tmp')).length, 0);
    record('F08-D-1', '1st Recovery = 60s & Atomic State Save (Real Clock)', 'PASS', `count=${rec1.count}, remainingMs~=${delta1}, tmpFiles=0`);

    // --- Step 2: Real Daemon #2 after real 60s wait -> old mutation not re-run + 2nd fence reserves 120s ---
    const stop1 = await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    assert.strictEqual(stop1.data.ok, true);
    await waitFor(() => d1.exitCode !== null, 30000);
    assert.strictEqual(JSON.parse(fs.readFileSync(recoveryPath, 'utf8')).count, 1);

    const d2 = spawnDaemon();
    // Wait until real 60s cooldown finishes and worker reconnects (no simulated clock!)
    await waitFor(() => server.connectionManager.getConnectedAgents().length === 1, 90000);
    await new Promise(r => setTimeout(r, 1500));
    assert.strictEqual(fs.readFileSync(mutationLog, 'utf8').trim().split(/\r?\n/).length, 1, 'Old mutation must not re-run');

    server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');
    await waitFor(() => JSON.parse(fs.readFileSync(recoveryPath, 'utf8')).count === 2, 30000);
    const rec2 = JSON.parse(fs.readFileSync(recoveryPath, 'utf8'));
    const delta2 = rec2.notBefore - Date.now();
    assert.ok(delta2 > 100000 && delta2 <= 125000, `Expected ~120s delay, got ${delta2}ms`);
    record('F08-D-2', '2nd Recovery = 120s Across Real Daemon Restart (Real Clock)', 'PASS', `d2 preserved count=1 and advanced to count=${rec2.count}, remainingMs~=${delta2}, oldMutationExecutions=1`);
    await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    await waitFor(() => d2.exitCode !== null, 30000);

    // --- Step 3: Real Daemon #3 started during active 120s cooldown preserves remaining delay ---
    const d3 = spawnDaemon();
    let ctrl3;
    await waitFor(() => {
      if (!fs.existsSync(controlPath)) return false;
      ctrl3 = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
      return Number.isInteger(ctrl3.agentPid) && ctrl3.agentPid > 0;
    }, 60000);
    const cmd3 = getProcessCmdLine(ctrl3.agentPid);
    const match3 = cmd3.match(/--supervised-recovery-delay-ms\s+(\d+)/);
    assert.ok(match3 && Number(match3[1]) > 30000 && Number(match3[1]) <= 120000, `Expected preserved 120s cooldown arg, got: ${cmd3}`);
    assert.strictEqual(server.connectionManager.getConnectedAgents().length, 0, 'Worker must stay in cooldown before notBefore');
    record('F08-D-DAEMON-RESTART', 'Daemon Restart Preserves Active Cooldown & Count (Real Clock)', 'PASS', `d3 passed --supervised-recovery-delay-ms ${match3[1]} with count=2`);
    await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    await waitFor(() => d3.exitCode !== null, 30000);

    // --- Step 4: Same-daemon worker crash (exit 1) & restart preserves count=2 and cooldown ---
    const fakeRel = path.join(dirs.root, 'fake-worker-restart-rel');
    fs.mkdirSync(path.join(fakeRel, 'dist', 'local-agent'), { recursive: true });
    fs.mkdirSync(path.join(fakeRel, 'dist', 'cli'), { recursive: true });
    fs.copyFileSync(path.join(VNEXT_ROOT, 'dist', 'local-agent', 'service-exit-codes.js'), path.join(fakeRel, 'dist', 'local-agent', 'service-exit-codes.js'));
    const spawnLog = path.join(dirs.root, 'worker-spawns.json');
    fs.writeFileSync(path.join(fakeRel, 'dist', 'cli', 'agent-cli.js'), `
      const fs = require('fs');
      const spawns = fs.existsSync(${JSON.stringify(spawnLog)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(spawnLog)}, 'utf8')) : [];
      spawns.push({ pid: process.pid, argv: process.argv.slice(2) });
      fs.writeFileSync(${JSON.stringify(spawnLog)}, JSON.stringify(spawns));
      if (spawns.length === 1) process.exit(1);
      setInterval(() => {}, 1000);
    `);
    const dw = spawnDaemon({ DEVSPACE_RELEASE_DIR: fakeRel });
    await waitFor(() => {
      if (!fs.existsSync(spawnLog)) return false;
      return JSON.parse(fs.readFileSync(spawnLog, 'utf8')).length >= 2;
    }, 60000);
    const workerSpawns = JSON.parse(fs.readFileSync(spawnLog, 'utf8'));
    assert.notStrictEqual(workerSpawns[0].pid, workerSpawns[1].pid);
    const delayArgIdx = workerSpawns[1].argv.indexOf('--supervised-recovery-delay-ms');
    const delayAfterWorkerRestart = Number(workerSpawns[1].argv[delayArgIdx + 1]);
    assert.ok(delayAfterWorkerRestart > 5000 && delayAfterWorkerRestart <= 120000, `Expected preserved delay after worker restart, got ${delayAfterWorkerRestart}`);
    assert.strictEqual(JSON.parse(fs.readFileSync(recoveryPath, 'utf8')).count, 2);
    await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '2000']);
    await waitFor(() => dw.exitCode !== null, 30000);
    record('F08-D-WORKER-RESTART', 'Worker Restart Preserves Recovery Budget', 'PASS', `Worker1(${workerSpawns[0].pid}) exited(1) -> same daemon restarted Worker2(${workerSpawns[1].pid}) with --supervised-recovery-delay-ms ${delayAfterWorkerRestart}, count=2`);

    // --- Step 5: Simulated cooldown elapsed -> 3rd Recovery = 300s (real daemon/worker) ---
    fs.writeFileSync(recoveryPath, JSON.stringify({ version: 1, count: 2, notBefore: Date.now() - 1000 }));
    const d4 = spawnDaemon();
    await waitFor(() => server.connectionManager.getConnectedAgents().length === 1, 60000);
    server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');
    await waitFor(() => JSON.parse(fs.readFileSync(recoveryPath, 'utf8')).count === 3, 30000);
    const rec3 = JSON.parse(fs.readFileSync(recoveryPath, 'utf8'));
    const delta3 = rec3.notBefore - Date.now();
    assert.ok(delta3 > 280000 && delta3 <= 305000, `Expected ~300s delay, got ${delta3}ms`);
    record('F08-D-3', '3rd Recovery = 300s (Simulated Cooldown Elapsed Between Real Processes)', 'PASS', `count=${rec3.count}, remainingMs~=${delta3}`);
    await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    await waitFor(() => d4.exitCode !== null, 30000);

    // --- Step 6: Simulated cooldown elapsed -> 4th Fence Exceeds Budget -> Fail-Closed ---
    fs.writeFileSync(recoveryPath, JSON.stringify({ version: 1, count: 3, notBefore: Date.now() - 1000 }));
    const d5 = spawnDaemon();
    await waitFor(() => server.connectionManager.getConnectedAgents().length === 1, 60000);
    server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');
    await waitFor(() => d5.exitCode !== null, 60000);
    assert.strictEqual(d5.exitCode, 0);
    const h5 = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
    assert.strictEqual(h5.phase, 'FAIL_CLOSED');
    assert.strictEqual(h5.reason, 'POLICY_REJECTED');
    assert.strictEqual(h5.exitCode, 12);
    record('F08-D-EXHAUST', '4th Recovery Exceeds Budget -> Fail-Closed (Real Daemon + Worker)', 'PASS', `daemonExit=0, healthPhase=${h5.phase}, reason=${h5.reason}, workerExitCode=${h5.exitCode}`);

    // --- Step 7: Unverified/Corrupted Recovery State Must NOT Auto-Reset ---
    fs.writeFileSync(recoveryPath, '{corrupted_json');
    const d6 = spawnDaemon();
    await waitFor(() => d6.exitCode !== null, 60000);
    assert.strictEqual(d6.exitCode, 0);
    const h6 = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
    assert.strictEqual(h6.phase, 'FAIL_CLOSED');
    assert.strictEqual(h6.reason, 'RECOVERY_STATE_UNVERIFIED');
    assert.strictEqual(fs.readFileSync(recoveryPath, 'utf8'), '{corrupted_json');

    fs.writeFileSync(recoveryPath, JSON.stringify({ version: 1, count: 99, notBefore: Date.now() }));
    const d7 = spawnDaemon();
    await waitFor(() => d7.exitCode !== null, 60000);
    assert.strictEqual(d7.exitCode, 0);
    const h7 = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
    assert.strictEqual(h7.phase, 'FAIL_CLOSED');
    assert.strictEqual(h7.reason, 'RECOVERY_STATE_UNVERIFIED');

    fs.writeFileSync(recoveryPath, JSON.stringify({ version: 1, count: 1, notBefore: 9_000_000 }));
    const tamperBudget = createSessionRecoveryBudget(dirs.controlDir, reg.deviceId, () => true, () => 1_000_000);
    assert.throws(() => tamperBudget.initialDelay(), /Recovery clock changed/);
    record('F08-D-CORRUPT', 'Unverified/Corrupted/Clock-Tampered Recovery State Fails Closed Without Auto-Reset', 'PASS', `Corrupted/invalid/tampered states produced ${h6.reason}/${h7.reason}/clock-audit error without reset`);

    // --- Step 8: Stale uncertain mutation task does NOT re-execute after recovery ---
    fs.unlinkSync(recoveryPath);
    const d8 = spawnDaemon();
    await waitFor(() => server.connectionManager.getConnectedAgents().length === 1, 60000);
    const sessionId = server.connectionManager.getConnectedAgents()[0].sessionId;
    const staleTask = server.taskStore.createTask({ backend: 'local', capability: 'local:build_project', targetDeviceId: reg.deviceId, payload: { projectId: 'mut-proj', commandId: 'inc' }, maxRetries: 3 });
    server.taskStore.claimTaskById(staleTask.taskId, reg.deviceId, 1, sessionId);
    server.taskStore.startTask(staleTask.taskId, reg.deviceId, sessionId);
    staleTask.lease.leaseExpiresAt = Date.now() - 1000;
    server.taskStore.recoverStaleTasks();
    assert.strictEqual(staleTask.status, 'stale');
    assert.strictEqual(staleTask.error.code, 'MUTATION_UNCERTAIN_ON_STALE');
    server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');
    await waitFor(() => fs.existsSync(recoveryPath), 30000);
    await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    await waitFor(() => d8.exitCode !== null, 30000);

    fs.writeFileSync(recoveryPath, JSON.stringify({ version: 1, count: 1, notBefore: Date.now() - 1000 }));
    const d9 = spawnDaemon();
    await waitFor(() => server.connectionManager.getConnectedAgents().length === 1, 60000);
    await new Promise(r => setTimeout(r, 1500));
    assert.strictEqual(server.taskStore.getTask(staleTask.taskId).status, 'stale');
    assert.strictEqual(fs.readFileSync(mutationLog, 'utf8').trim().split(/\r?\n/).length, 1);
    await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    await waitFor(() => d9.exitCode !== null, 30000);
    record('F08-D-NO-REEXEC', 'Old/Uncertain Mutation Task Not Re-Executed Across Recovery', 'PASS', `Stale mutation remained ${server.taskStore.getTask(staleTask.taskId).status}; execution log count remained 1`);
  } catch (err) {
    console.error('[ERROR_IN_RECOVERY_TEST]', err);
    dumpLogTail(dirs);
    throw err;
  } finally {
    for (const a of server.connectionManager.getConnectedAgents()) { try { a.socket.terminate(); } catch {} }
    await server.stop().catch(() => {});
    await cleanupDirs(dirs, spawned);
  }
}

async function testMonitorPendingToAlertCrossProcess() {
  const dirs = createIsolatedDirs('dsu-f08c-mon-');
  try {
    assertPrivateDirectory(dirs.controlDir, true);
    fs.writeFileSync(path.join(dirs.configDir, '.env'), 'GATEWAY_URL=ws://127.0.0.1:1/ws/agent\nAGENT_ID=mon-crossproc-dev\nAGENT_TOKEN=dsu_device_placeholder.sig\n');
    const first = await invokeMonitor(dirs);
    assert.strictEqual(first.code, 0);
    assert.strictEqual(first.report.phase, 'PENDING');
    assert.strictEqual(first.report.reason, 'DAEMON_UNAVAILABLE');

    const hash = deviceHash('mon-crossproc-dev');
    const reportPath = path.join(dirs.controlDir, `${hash}.monitor-health.json`);
    const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    saved.firstUnhealthyAt = Date.now() - 301_000;
    fs.writeFileSync(reportPath, JSON.stringify(saved));

    const second = await invokeMonitor(dirs);
    assert.strictEqual(second.code, 1);
    assert.strictEqual(second.report.phase, 'ALERT');
    assert.strictEqual(second.report.reason, 'DAEMON_UNAVAILABLE');
    record('F08-C-MON-5M', 'Cross-Process Health Monitor 5-Min Persistent Alert (Simulated Clock)', 'PASS', `1st=${first.report.phase}(exit=${first.code}) -> 2nd=${second.report.phase}(exit=${second.code})`);
  } finally {
    await fs.promises.rm(dirs.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function main() {
  console.log('=== F08-C & F08-D Supplemental Isolated Verification ===');
  await testAclPs51();
  await testDuplicateSessionLoopback();
  await testRecoveryBudgetCrossProcess();
  await testMonitorPendingToAlertCrossProcess();
  console.log('ALL_SUPPLEMENTAL_PASSED=' + results.length);
}

main().catch(err => {
  console.error('SUPPLEMENTAL_FAILED:', err);
  process.exit(1);
});
