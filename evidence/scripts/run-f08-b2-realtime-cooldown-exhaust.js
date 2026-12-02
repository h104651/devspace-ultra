const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const VNEXT_ROOT = path.resolve(process.env.DEVSPACE_VNEXT_ROOT || path.join(__dirname, '..', '..', 'vnext'));
const { GatewayServer } = require(path.join(VNEXT_ROOT, 'dist/gateway/server'));
const { assertPrivateDirectory } = require(path.join(VNEXT_ROOT, 'scripts/windows/ipc-security'));

const DAEMON_SCRIPT = path.join(VNEXT_ROOT, 'scripts/windows/agent-daemon.js');
const IPC_CONTROL_SCRIPT = path.join(VNEXT_ROOT, 'scripts/windows/ipc-control.js');

function createIsolatedDirs(prefix) {
  const root = path.join(os.homedir(), prefix + crypto.randomBytes(6).toString('hex'));
  assertPrivateDirectory(root, true);
  const configDir = path.join(root, 'config');
  const logDir = path.join(root, 'logs');
  const homeDir = path.join(root, 'home');
  const lockDir = path.join(homeDir, '.devspace-ultra', 'agent-locks');
  const controlDir = path.join(homeDir, '.devspace-ultra', 'agent-control');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(lockDir, { recursive: true });
  return { root, releaseDir: VNEXT_ROOT, configDir, logDir, homeDir, lockDir, controlDir };
}

function buildEnv(dirs) {
  const overrides = {
    USERPROFILE: dirs.homeDir,
    HOME: dirs.homeDir,
    DEVSPACE_RELEASE_DIR: dirs.releaseDir,
    DEVSPACE_CONFIG_DIR: dirs.configDir,
    DEVSPACE_LOG_DIR: dirs.logDir,
    DEVSPACE_AGENT_LOCK_DIR: dirs.lockDir,
    DEVSPACE_AGENT_CONTROL_DIR: dirs.controlDir
  };
  const keys = new Set(Object.keys(overrides).map(k => k.toUpperCase()));
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !keys.has(k.toUpperCase()) && !/^(DEVSPACE_|AGENT_|GATEWAY_URL$)/i.test(k))
  );
  return { ...inherited, ...overrides };
}

async function waitFor(fn, timeoutMs = 60000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout after ${timeoutMs}ms`);
}

function invokeIpc(dirs, args) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [IPC_CONTROL_SCRIPT, ...args, '--json'],
      { env: buildEnv(dirs), encoding: 'utf8', timeout: 60000, windowsHide: true },
      (err, stdout) => {
        try {
          if (!stdout.trim()) return reject(err || new Error('Empty IPC output'));
          resolve({ code: err ? err.code : 0, data: JSON.parse(stdout.trim()) });
        } catch (e) {
          reject(e);
        }
      }
    );
  });
}

function deviceHash(deviceId) {
  return crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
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
      catch { try { d.kill('SIGKILL'); } catch {} }
    }
  }
  for (const p of recordedWorkerPids(dirs)) workers.add(p);
  await waitFor(() => [...workers].every(p => !pidStillAlive(p)), 30000).catch(() => {});
  await fs.promises.rm(dirs.root, { recursive: true, force: true, maxRetries: 25, retryDelay: 300 }).catch(() => {});
}

async function waitCooldownAndReconnect({ server, dirs, deviceId, expectedCount, expectedDelayMs, fenceAt, notBefore }) {
  const preDeadline = notBefore - 2500;
  while (Date.now() < preDeadline) {
    assert.strictEqual(
      server.connectionManager.getConnectedAgents().length,
      0,
      `Worker reconnected early before notBefore during cooldown #${expectedCount}`
    );
    await new Promise(r => setTimeout(r, Math.min(5000, Math.max(500, preDeadline - Date.now()))));
  }
  await waitFor(async () => {
    if (server.connectionManager.getConnectedAgents().length !== 1) return false;
    const st = await invokeIpc(dirs, ['status', '--device-id', deviceId]);
    return st.data.ok === true && st.data.gatewayConnection?.recentAck === true;
  }, 60000, 500);
  const actualWaitMs = Date.now() - fenceAt;
  assert.ok(actualWaitMs >= expectedDelayMs - 2000, `Cooldown #${expectedCount} elapsed ${actualWaitMs}ms < ${expectedDelayMs - 2000}ms`);
  return actualWaitMs;
}

async function main() {
  const startedAt = new Date().toISOString();
  const dirs = createIsolatedDirs('dsu-f08b2-cool-');
  const port = 33300 + Math.floor(Math.random() * 190);
  const server = new GatewayServer({
    port,
    host: '127.0.0.1',
    storageDir: path.join(dirs.root, 'gw'),
    masterSecret: 'f08b2-realtime-cooldown-secret-32ch!'
  });
  const spawned = [];
  const report = {
    testId: 'F08-B-2',
    name: 'Real-Time Full 60+120+300s Cooldown Chain & 4th Recovery Fail-Closed',
    startedAt,
    clockMode: 'real_wall_clock',
    steps: []
  };

  try {
    console.log(`[${startedAt}] === F08-B-2 Real-Time 60+120+300s Cooldown & 4th Fail-Closed Verification ===`);
    await server.start();
    const reg = server.authManager.registerDevice('F08B2 CooldownChain', 'windows', ['local:read'], 'f08b2-cooldown-chain');
    const hash = deviceHash(reg.deviceId);
    const recoveryPath = path.join(dirs.controlDir, `${hash}.session-recovery.json`);
    const healthPath = path.join(dirs.controlDir, `${hash}.health.json`);
    const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);
    const lockPath = path.join(dirs.lockDir, `${hash}.lock`);

    fs.writeFileSync(
      path.join(dirs.configDir, '.env'),
      `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${reg.deviceId}\nAGENT_TOKEN=${reg.token}\n`
    );

    const daemon = spawn(process.execPath, [DAEMON_SCRIPT], { env: buildEnv(dirs), stdio: 'ignore', windowsHide: true });
    spawned.push(daemon);

    await waitFor(async () => {
      if (server.connectionManager.getConnectedAgents().length !== 1 || !fs.existsSync(controlPath)) return false;
      const st = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
      return st.data.ok === true && st.data.gatewayConnection?.recentAck === true;
    }, 60000, 500);
    const workerPid = JSON.parse(fs.readFileSync(controlPath, 'utf8')).agentPid;
    console.log(`[${new Date().toISOString()}] Initial daemon & worker (pid=${workerPid}) registered and ACKed.`);

    const expectedDelays = [60_000, 120_000, 300_000];
    for (let i = 0; i < expectedDelays.length; i++) {
      const count = i + 1;
      const expectedDelayMs = expectedDelays[i];
      const fenceAt = Date.now();
      server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');

      await waitFor(() => {
        if (!fs.existsSync(recoveryPath)) return false;
        return JSON.parse(fs.readFileSync(recoveryPath, 'utf8')).count === count;
      }, 30000, 150);
      const rec = JSON.parse(fs.readFileSync(recoveryPath, 'utf8'));
      const remainingMs = rec.notBefore - Date.now();
      assert.strictEqual(rec.version, 1);
      assert.ok(remainingMs > expectedDelayMs - 15000 && remainingMs <= expectedDelayMs + 5000, `Fence #${count} remainingMs=${remainingMs}`);
      console.log(`[${new Date().toISOString()}] Fence #${count} reserved: count=${rec.count}, expectedDelayMs=${expectedDelayMs}, notBefore=${new Date(rec.notBefore).toISOString()}`);

      const actualWaitMs = await waitCooldownAndReconnect({
        server,
        dirs,
        deviceId: reg.deviceId,
        expectedCount: count,
        expectedDelayMs,
        fenceAt,
        notBefore: rec.notBefore
      });
      assert.strictEqual(JSON.parse(fs.readFileSync(controlPath, 'utf8')).agentPid, workerPid, 'Same worker PID should execute in-process recovery');
      console.log(`[${new Date().toISOString()}] [PASS] Cooldown #${count} (${expectedDelayMs}ms) elapsed in real time (${actualWaitMs}ms); worker reconnected & ACKed.`);
      report.steps.push({ step: `FENCE_${count}_COOLDOWN_${expectedDelayMs / 1000}S`, status: 'PASS', count: rec.count, expectedDelayMs, actualWaitMs });
    }

    // 4th Fence -> Exceeds 3-retry budget -> Fail-Closed
    const fence4At = Date.now();
    server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');
    await waitFor(() => daemon.exitCode !== null, 45000, 250);
    const failClosedMs = Date.now() - fence4At;

    assert.strictEqual(daemon.exitCode, 0, `Expected daemon exit 0 on fail-closed, got ${daemon.exitCode}`);
    const health = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
    assert.strictEqual(health.phase, 'FAIL_CLOSED');
    assert.strictEqual(health.reason, 'POLICY_REJECTED');
    assert.strictEqual(health.exitCode, 12);
    assert.strictEqual(fs.existsSync(controlPath), false, 'Control file must be removed on fail-closed exit');
    assert.strictEqual(fs.existsSync(lockPath), false, 'Worker lock must be removed on clean POLICY_REJECTED exit');
    assert.strictEqual(JSON.parse(fs.readFileSync(recoveryPath, 'utf8')).count, 3);
    console.log(`[${new Date().toISOString()}] [PASS] 4th fence failed closed in ${failClosedMs}ms: daemonExit=0, health=${health.phase}/${health.reason}, workerExit=${health.exitCode}`);
    report.steps.push({ step: 'FENCE_4_FAIL_CLOSED', status: 'PASS', daemonExit: daemon.exitCode, healthPhase: health.phase, reason: health.reason, workerExitCode: health.exitCode, elapsedMs: failClosedMs });

    report.finishedAt = new Date().toISOString();
    report.status = 'PASS';
    if (process.env.F08_REPORT_PATH) {
      fs.writeFileSync(process.env.F08_REPORT_PATH, JSON.stringify(report, null, 2));
    }
    console.log(`[${report.finishedAt}] [PASS] F08-B-2 COMPLETE (60s+120s+300s real cooldowns + 4th fail-closed)`);
  } finally {
    for (const a of server.connectionManager.getConnectedAgents()) { try { a.socket.terminate(); } catch {} }
    await server.stop().catch(() => {});
    await cleanupDirs(dirs, spawned);
  }
}

main().catch(err => {
  console.error('F08_B2_FAILED:', err);
  process.exit(1);
});
