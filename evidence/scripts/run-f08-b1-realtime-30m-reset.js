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

async function main() {
  const startedAt = new Date().toISOString();
  const dirs = createIsolatedDirs('dsu-f08b1-30m-');
  const port = 33100 + Math.floor(Math.random() * 190);
  const server = new GatewayServer({
    port,
    host: '127.0.0.1',
    storageDir: path.join(dirs.root, 'gw'),
    masterSecret: 'f08b1-realtime-30m-reset-secret-32ch!'
  });
  const spawned = [];
  const report = {
    testId: 'F08-B-1',
    name: 'Real-Time 30-Minute Stable Session & Heartbeat ACK -> Recovery Budget Reset',
    startedAt,
    clockMode: 'real_wall_clock',
    assertions: [],
    soakCheckpoints: []
  };

  try {
    console.log(`[${startedAt}] === F08-B-1 Real-Time 30-Minute Stable Reset Verification ===`);
    await server.start();
    const reg = server.authManager.registerDevice('F08B1 StableReset', 'windows', ['local:read'], 'f08b1-stable-reset');
    const hash = deviceHash(reg.deviceId);
    const recoveryPath = path.join(dirs.controlDir, `${hash}.session-recovery.json`);
    const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);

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
    console.log(`[${new Date().toISOString()}] Initial registration & HEARTBEAT_ACK confirmed.`);

    // Trigger 1st fence to establish count=1 before 30-minute soak
    const fence1At = Date.now();
    server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');
    await waitFor(() => fs.existsSync(recoveryPath), 30000);
    const rec1 = JSON.parse(fs.readFileSync(recoveryPath, 'utf8'));
    const delta1 = rec1.notBefore - Date.now();
    assert.strictEqual(rec1.version, 1);
    assert.strictEqual(rec1.count, 1);
    assert.ok(delta1 > 45000 && delta1 <= 65000, `Expected ~60s initial cooldown, got ${delta1}ms`);
    console.log(`[${new Date().toISOString()}] 1st fence recorded: count=${rec1.count}, notBefore=${new Date(rec1.notBefore).toISOString()}, remainingMs=${delta1}`);
    report.assertions.push({ id: 'B1-PRE-FENCE', status: 'PASS', count: rec1.count, remainingMs: delta1 });

    // Wait real 60s cooldown for automatic reconnect
    await waitFor(async () => {
      if (server.connectionManager.getConnectedAgents().length !== 1) return false;
      const st = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
      return st.data.ok === true && st.data.gatewayConnection?.recentAck === true;
    }, 95000, 500);
    const reconnect1Ms = Date.now() - fence1At;
    assert.ok(reconnect1Ms >= 58000, `Expected real >=58s reconnect wait, got ${reconnect1Ms}ms`);
    assert.strictEqual(JSON.parse(fs.readFileSync(recoveryPath, 'utf8')).count, 1);

    const stableSessionId = server.connectionManager.getConnectedAgents()[0].sessionId;
    const soakStartMs = Date.now();
    const soakTargetMs = 30 * 60_000 + 25_000; // 30m 25s real wall-clock
    console.log(`[${new Date(soakStartMs).toISOString()}] Reconnected in ${reconnect1Ms}ms (sessionId=${stableSessionId}, count=1). Starting continuous 30m25s soak...`);

    while (Date.now() - soakStartMs < soakTargetMs) {
      const remaining = soakTargetMs - (Date.now() - soakStartMs);
      await new Promise(r => setTimeout(r, Math.min(60_000, Math.max(1000, remaining))));
      const agents = server.connectionManager.getConnectedAgents();
      assert.strictEqual(agents.length, 1, 'Agent disconnected during 30m soak');
      assert.strictEqual(agents[0].sessionId, stableSessionId, 'Session ID changed during 30m soak');
      const st = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
      assert.strictEqual(st.data.ok, true);
      assert.strictEqual(st.data.gatewayConnection.state, 'HEARTBEAT_ACK');
      assert.strictEqual(st.data.gatewayConnection.recentAck, true);
      const elapsedSec = Math.round((Date.now() - soakStartMs) / 1000);
      const cp = { at: new Date().toISOString(), elapsedSec, state: st.data.gatewayConnection.state, ageMs: st.data.gatewayConnection.ageMs, recentAck: st.data.gatewayConnection.recentAck };
      report.soakCheckpoints.push(cp);
      console.log(`[${cp.at}] SOAK_CHECKPOINT elapsed=${elapsedSec}s state=${cp.state} ageMs=${cp.ageMs} recentAck=${cp.recentAck}`);
    }

    // Ensure a very fresh HEARTBEAT_ACK right before triggering the 2nd fence
    await waitFor(async () => {
      const st = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
      return st.data.ok && st.data.gatewayConnection.recentAck && st.data.gatewayConnection.ageMs <= 15000;
    }, 20000, 1000);

    const soakElapsedMs = Date.now() - soakStartMs;
    assert.ok(soakElapsedMs >= 30 * 60_000, `Soak elapsed ${soakElapsedMs}ms < 1800000ms`);
    console.log(`[${new Date().toISOString()}] 30m+ continuous stable session verified (${soakElapsedMs}ms). Triggering 2nd fence to verify recovery budget reset...`);

    const fence2At = Date.now();
    server.connectionManager.getConnectedAgents()[0].socket.close(1008, 'Session fenced: authority missing');
    await waitFor(() => {
      const cur = JSON.parse(fs.readFileSync(recoveryPath, 'utf8'));
      return cur.notBefore > rec1.notBefore;
    }, 30000);
    const rec2 = JSON.parse(fs.readFileSync(recoveryPath, 'utf8'));
    const delta2 = rec2.notBefore - Date.now();
    // Because budget reset (stable=true -> count reset to 0 before reserve), count becomes 1 (NOT 2!) and delay is ~60s (NOT 120s!)
    assert.strictEqual(rec2.version, 1);
    assert.strictEqual(rec2.count, 1, `Expected recovery budget reset so count=1 (not 2), got ${rec2.count}`);
    assert.ok(delta2 > 45000 && delta2 <= 65000, `Expected reset 60s delay (not 120s), got ${delta2}ms`);
    console.log(`[${new Date().toISOString()}] [PASS] Recovery Budget Reset verified! count=${rec2.count} (reset from 1->0->1), remainingMs=${delta2}`);
    report.assertions.push({ id: 'B1-RESET-RESERVE', status: 'PASS', soakElapsedMs, count: rec2.count, remainingMs: delta2 });

    // Also wait the 60s cooldown to confirm clean post-reset reconnect + ACK
    await waitFor(async () => {
      if (server.connectionManager.getConnectedAgents().length !== 1) return false;
      const st = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
      return st.data.ok === true && st.data.gatewayConnection?.recentAck === true;
    }, 95000, 500);
    const reconnect2Ms = Date.now() - fence2At;
    assert.ok(reconnect2Ms >= 58000 && reconnect2Ms <= 90000, `Expected ~60s post-reset reconnect, got ${reconnect2Ms}ms`);
    report.assertions.push({ id: 'B1-POST-RESET-RECONNECT', status: 'PASS', reconnectMs: reconnect2Ms });

    const stopRes = await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    assert.strictEqual(stopRes.data.ok, true);
    await waitFor(() => daemon.exitCode !== null, 30000);
    assert.strictEqual(daemon.exitCode, 0);

    report.finishedAt = new Date().toISOString();
    report.status = 'PASS';
    if (process.env.F08_REPORT_PATH) {
      fs.writeFileSync(process.env.F08_REPORT_PATH, JSON.stringify(report, null, 2));
    }
    console.log(`[${report.finishedAt}] [PASS] F08-B-1 COMPLETE (soakMs=${soakElapsedMs}, resetCount=${rec2.count}, postResetReconnectMs=${reconnect2Ms})`);
  } finally {
    for (const a of server.connectionManager.getConnectedAgents()) { try { a.socket.terminate(); } catch {} }
    await server.stop().catch(() => {});
    await cleanupDirs(dirs, spawned);
  }
}

main().catch(err => {
  console.error('F08_B1_FAILED:', err);
  process.exit(1);
});
