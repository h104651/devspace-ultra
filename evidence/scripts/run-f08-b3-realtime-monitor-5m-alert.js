const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');

const VNEXT_ROOT = path.resolve(process.env.DEVSPACE_VNEXT_ROOT || path.join(__dirname, '..', '..', 'vnext'));
const { GatewayServer } = require(path.join(VNEXT_ROOT, 'dist/gateway/server'));
const { assertPrivateDirectory } = require(path.join(VNEXT_ROOT, 'scripts/windows/ipc-security'));

const DAEMON_SCRIPT = path.join(VNEXT_ROOT, 'scripts/windows/agent-daemon.js');
const IPC_CONTROL_SCRIPT = path.join(VNEXT_ROOT, 'scripts/windows/ipc-control.js');
const WIN_SCRIPTS_DIR = path.join(VNEXT_ROOT, 'scripts/windows');
const PS51 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function runPs51(cmd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
  env.PSModulePath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  return spawnSync(PS51, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000
  });
}

function createIsolatedDirs(prefix) {
  const root = path.join(os.homedir(), prefix + crypto.randomBytes(6).toString('hex'));
  assertPrivateDirectory(root, true);
  const launcherDir = path.join(root, 'launcher');
  const configDir = path.join(root, 'config');
  const logDir = path.join(root, 'logs');
  const homeDir = path.join(root, 'home');
  const lockDir = path.join(homeDir, '.devspace-ultra', 'agent-locks');
  const controlDir = path.join(homeDir, '.devspace-ultra', 'agent-control');
  fs.mkdirSync(launcherDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(lockDir, { recursive: true });
  assertPrivateDirectory(controlDir, true);
  return { root, releaseDir: VNEXT_ROOT, launcherDir, configDir, logDir, homeDir, lockDir, controlDir };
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

async function waitFor(fn, timeoutMs = 60000, intervalMs = 500) {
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

function getTaskMeta(taskName) {
  const res = runPs51(`
    $t = Get-ScheduledTask -TaskName '${taskName}' -TaskPath '\\' -ErrorAction SilentlyContinue
    if (-not $t) { Write-Output 'null'; exit 0 }
    $info = Get-ScheduledTaskInfo -TaskName '${taskName}' -TaskPath '\\'
    [PSCustomObject]@{
      taskName = $t.TaskName
      state = [string]$t.State
      lastRunTime = $info.LastRunTime.ToString('o')
      lastTaskResult = [int64]$info.LastTaskResult
    } | ConvertTo-Json -Compress
  `);
  assert.strictEqual(res.status, 0, res.stderr);
  const txt = res.stdout.trim();
  return txt === 'null' ? null : JSON.parse(txt);
}

function unregisterExactTask(taskName) {
  const res = runPs51(`
    $t = Get-ScheduledTask -TaskName '${taskName}' -TaskPath '\\' -ErrorAction SilentlyContinue
    if ($t) {
      try { Stop-ScheduledTask -TaskName '${taskName}' -TaskPath '\\' -ErrorAction SilentlyContinue } catch {}
      Unregister-ScheduledTask -TaskName '${taskName}' -TaskPath '\\' -Confirm:$false
    }
  `);
  return res.status === 0;
}

async function main() {
  const startedAt = new Date().toISOString();
  const suffix = crypto.randomBytes(4).toString('hex');
  const taskName = `DevSpaceUltra_HealthMonitor_F08B3_${suffix}`;
  const dirs = createIsolatedDirs('dsu-f08b3-mon5m-');
  const port = 33500 + Math.floor(Math.random() * 190);
  const server = new GatewayServer({
    port,
    host: '127.0.0.1',
    storageDir: path.join(dirs.root, 'gw'),
    masterSecret: 'f08b3-realtime-5m-alert-secret-32ch!'
  });
  const spawned = [];
  const report = {
    testId: 'F08-B-3',
    name: 'Real-Time 5-Minute Persistent Unhealthy -> Scheduled Task ALERT',
    startedAt,
    clockMode: 'real_wall_clock',
    taskName,
    runs: []
  };

  try {
    console.log(`[${startedAt}] === F08-B-3 Real-Time 5-Minute Monitor Scheduled Task ALERT Verification ===`);
    for (const f of ['service-config.js', 'monitor-agent-health.js', 'ipc-control.js', 'ipc-security.js', 'ipc-private-acl.ps1']) {
      fs.copyFileSync(path.join(WIN_SCRIPTS_DIR, f), path.join(dirs.launcherDir, f));
    }
    fs.writeFileSync(path.join(dirs.launcherDir, 'service-config.json'), JSON.stringify({
      releaseDir: VNEXT_ROOT,
      configDir: dirs.configDir,
      logDir: dirs.logDir,
      envFile: path.join(dirs.configDir, '.env')
    }));

    await server.start();
    const reg = server.authManager.registerDevice('F08B3 Real5M', 'windows', ['local:read'], 'f08b3-mon5m-dev');
    const hash = deviceHash(reg.deviceId);
    const monitorReportPath = path.join(dirs.controlDir, `${hash}.monitor-health.json`);
    const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);

    fs.writeFileSync(
      path.join(dirs.configDir, '.env'),
      `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${reg.deviceId}\nAGENT_TOKEN=${reg.token}\n`
    );

    const daemon = spawn(process.execPath, [DAEMON_SCRIPT], { env: buildEnv(dirs), stdio: 'ignore', windowsHide: true });
    spawned.push(daemon);

    await waitFor(async () => {
      if (!fs.existsSync(controlPath)) return false;
      const st = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
      return st.data.ok === true && st.data.gatewayConnection?.recentAck === true;
    }, 60000, 500);
    console.log(`[${new Date().toISOString()}] Isolated daemon+worker healthy and ACKed.`);

    const cmdArgs = [
      '/c',
      `set "USERPROFILE=${dirs.homeDir}" && set "HOME=${dirs.homeDir}" && set "DEVSPACE_RELEASE_DIR=${VNEXT_ROOT}" && set "DEVSPACE_CONFIG_DIR=${dirs.configDir}" && set "DEVSPACE_LOG_DIR=${dirs.logDir}" && set "DEVSPACE_AGENT_LOCK_DIR=${dirs.lockDir}" && set "DEVSPACE_AGENT_CONTROL_DIR=${dirs.controlDir}" && "${process.execPath}" "${path.join(dirs.launcherDir, 'monitor-agent-health.js')}"`
    ].join(' ');

    const regRes = runPs51(`
      $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
      $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '${cmdArgs.replace(/'/g, "''")}' -WorkingDirectory '${dirs.launcherDir.replace(/'/g, "''")}'
      $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(20) -RepetitionInterval (New-TimeSpan -Minutes 1)
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
      $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
      Register-ScheduledTask -TaskName '${taskName}' -TaskPath '\\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
    `);
    assert.strictEqual(regRes.status, 0, regRes.stderr);

    // Wait for Run 1 -> HEALTHY
    await waitFor(() => {
      const m = getTaskMeta(taskName);
      return m && m.state !== 'Running' && m.lastTaskResult !== 267009 && fs.existsSync(monitorReportPath);
    }, 120000, 1000);
    const meta1 = getTaskMeta(taskName);
    const rep1 = JSON.parse(fs.readFileSync(monitorReportPath, 'utf8'));
    assert.strictEqual(meta1.lastTaskResult, 0);
    assert.strictEqual(rep1.phase, 'HEALTHY');
    assert.strictEqual(rep1.reason, 'RECENT_GATEWAY_ACK');
    report.runs.push({ run: 1, lastRunTime: meta1.lastRunTime, lastTaskResult: meta1.lastTaskResult, ...rep1 });
    console.log(`[${new Date().toISOString()}] Scheduled Task Run 1: phase=${rep1.phase}, lastTaskResult=${meta1.lastTaskResult}, lastRunTime=${meta1.lastRunTime}`);

    // Induce real persistent abnormal state by stopping the GatewayServer while daemon/worker keep running
    for (const a of server.connectionManager.getConnectedAgents()) { try { a.socket.terminate(); } catch {} }
    await server.stop();
    await waitFor(async () => {
      const st = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
      return st.data.ok === true && st.data.gatewayConnection?.recentAck === false;
    }, 30000, 500);
    const unhealthyConfirmedAt = Date.now();
    console.log(`[${new Date(unhealthyConfirmedAt).toISOString()}] Loopback gateway stopped; daemon reports recentAck=false. Waiting for natural 1-min Scheduled Task triggers across >= 5 real minutes...`);

    let lastSeenRecordedAt = rep1.recordedAt;
    let firstUnhealthyAt = null;
    let runCounter = 1;
    let alerted = false;
    const deadline = Date.now() + 540_000; // 9 min hard bound

    while (Date.now() < deadline && !alerted) {
      await new Promise(r => setTimeout(r, 1000));
      let rep;
      try { rep = JSON.parse(fs.readFileSync(monitorReportPath, 'utf8')); } catch { continue; }
      if (!rep || !rep.recordedAt || rep.recordedAt === lastSeenRecordedAt) continue;
      lastSeenRecordedAt = rep.recordedAt;
      // Wait briefly for monitor process & cmd wrapper to finish exiting before querying Task Scheduler once
      await new Promise(r => setTimeout(r, 1500));
      await waitFor(() => {
        const m0 = getTaskMeta(taskName);
        return m0 && m0.state !== 'Running' && m0.lastTaskResult !== 267009;
      }, 30000, 1000);
      const m = getTaskMeta(taskName);
      runCounter++;
      const recordedMs = Date.parse(rep.recordedAt);
      if (firstUnhealthyAt === null && rep.phase === 'HEALTHY' && recordedMs <= unhealthyConfirmedAt + 5000) {
        const entry = { run: runCounter, lastRunTime: m.lastRunTime, lastTaskResult: m.lastTaskResult, note: 'overlap_before_gateway_stop_confirmed', ...rep };
        report.runs.push(entry);
        console.log(`[${new Date().toISOString()}] Scheduled Task Run ${runCounter} (overlapped gateway stop): phase=${rep.phase}, lastTaskResult=${m.lastTaskResult}`);
        continue;
      }
      if (firstUnhealthyAt === null) {
        assert.strictEqual(rep.phase, 'PENDING', `Expected first unhealthy run to be PENDING, got ${rep.phase}`);
        assert.strictEqual(m.lastTaskResult, 0);
        firstUnhealthyAt = rep.firstUnhealthyAt;
      }
      const unhealthyElapsedMs = recordedMs - firstUnhealthyAt;
      const entry = { run: runCounter, lastRunTime: m.lastRunTime, lastTaskResult: m.lastTaskResult, unhealthyElapsedMs, ...rep };
      report.runs.push(entry);
      console.log(`[${new Date().toISOString()}] Scheduled Task Run ${runCounter}: phase=${rep.phase}, reason=${rep.reason}, lastTaskResult=${m.lastTaskResult}, unhealthyElapsedMs=${unhealthyElapsedMs}`);

      if (unhealthyElapsedMs < 300_000) {
        assert.strictEqual(rep.phase, 'PENDING', `Premature ALERT at ${unhealthyElapsedMs}ms`);
        assert.strictEqual(m.lastTaskResult, 0);
        assert.strictEqual(rep.firstUnhealthyAt, firstUnhealthyAt);
      } else {
        assert.strictEqual(rep.phase, 'ALERT', `Expected ALERT once unhealthyElapsedMs >= 300000 (got ${unhealthyElapsedMs}ms)`);
        assert.strictEqual(m.lastTaskResult, 1, `Expected LastTaskResult=1 on ALERT, got ${m.lastTaskResult}`);
        assert.strictEqual(rep.reason, 'GATEWAY_OR_WORKER_UNVERIFIED');
        assert.strictEqual(rep.firstUnhealthyAt, firstUnhealthyAt);
        alerted = true;
      }
    }

    assert.strictEqual(alerted, true, 'Did not observe Scheduled Task ALERT transition within timeout');
    const finalStatus = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
    assert.strictEqual(finalStatus.data.ok, true, 'Daemon must remain untouched by monitor');

    const stopRes = await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    assert.strictEqual(stopRes.data.ok, true);
    await waitFor(() => daemon.exitCode !== null, 30000);

    report.finishedAt = new Date().toISOString();
    report.status = 'PASS';
    if (process.env.F08_REPORT_PATH) {
      fs.writeFileSync(process.env.F08_REPORT_PATH, JSON.stringify(report, null, 2));
    }
    console.log(`[${report.finishedAt}] [PASS] F08-B-3 COMPLETE (runs=${runCounter}, firstUnhealthyAt=${new Date(firstUnhealthyAt).toISOString()})`);
  } finally {
    const u = unregisterExactTask(taskName);
    const gone = getTaskMeta(taskName) === null;
    for (const d of spawned) {
      if (d.exitCode === null && d.signalCode === null) { try { d.kill('SIGKILL'); } catch {} }
    }
    for (const a of server.connectionManager.getConnectedAgents()) { try { a.socket.terminate(); } catch {} }
    await server.stop().catch(() => {});
    await new Promise(r => setTimeout(r, 1000));
    await fs.promises.rm(dirs.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }).catch(() => {});
    console.log(`[CLEANUP] taskRemoved=${u && gone} (${taskName}), dirRemoved=${!fs.existsSync(dirs.root)}`);
  }
}

main().catch(err => {
  console.error('F08_B3_FAILED:', err);
  process.exit(1);
});
