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
    env, encoding: 'utf8', windowsHide: true, timeout: 30000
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
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !keys.has(k.toUpperCase()) && !/^(DEVSPACE_|AGENT_|GATEWAY_URL$)/i.test(k)));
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
    execFile(process.execPath, [IPC_CONTROL_SCRIPT, ...args, '--json'], { env: buildEnv(dirs), encoding: 'utf8', timeout: 60000, windowsHide: true }, (err, stdout) => {
      try {
        if (!stdout.trim()) return reject(err || new Error('Empty IPC output'));
        resolve({ code: err ? err.code : 0, data: JSON.parse(stdout.trim()) });
      } catch (e) { reject(e); }
    });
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
      logonType = [string]$t.Principal.LogonType
      runLevel = [string]$t.Principal.RunLevel
      multipleInstances = [string]$t.Settings.MultipleInstances
      interval = [string]$t.Triggers[0].Repetition.Interval
      execute = [string]$t.Actions[0].Execute
      arguments = [string]$t.Actions[0].Arguments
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
    if ($t) { Unregister-ScheduledTask -TaskName '${taskName}' -TaskPath '\\' -Confirm:$false }
  `);
  return res.status === 0;
}

const results = [];
function record(id, name, status, detail) {
  results.push({ id, name, status, detail });
  console.log(`[${status}] ${id} ${name}: ${detail}`);
}

async function main() {
  const suffix = crypto.randomBytes(4).toString('hex');
  const regTaskName = `DevSpaceUltra_HealthMonitor_F08E_Reg_${suffix}`;
  const execTaskName = `DevSpaceUltra_HealthMonitor_F08E_Exec_${suffix}`;
  const dirs = createIsolatedDirs('dsu-f08e-task-');
  const port = 32600 + Math.floor(Math.random() * 400);
  const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'f08e-test-master-secret-32-chars-min!' });
  const spawned = [];

  try {
    console.log('=== F08-E Health Monitor Scheduled Task Isolated Verification ===');
    for (const f of ['register-health-monitor-task.ps1', 'service-common.ps1', 'service-config.js', 'monitor-agent-health.js', 'ipc-control.js', 'ipc-security.js', 'ipc-private-acl.ps1']) {
      fs.copyFileSync(path.join(WIN_SCRIPTS_DIR, f), path.join(dirs.launcherDir, f));
    }
    fs.writeFileSync(path.join(dirs.launcherDir, 'service-config.json'), JSON.stringify({
      releaseDir: VNEXT_ROOT,
      configDir: dirs.configDir,
      logDir: dirs.logDir,
      envFile: path.join(dirs.configDir, '.env')
    }));

    await server.start();
    const reg = server.authManager.registerDevice('F08E Mon Test', 'windows', ['local:read'], 'f08e-mon-dev');
    const hash = deviceHash(reg.deviceId);
    const monitorReportPath = path.join(dirs.controlDir, `${hash}.monitor-health.json`);
    const healthPath = path.join(dirs.controlDir, `${hash}.health.json`);
    const recoveryPath = path.join(dirs.controlDir, `${hash}.session-recovery.json`);
    const lockPath = path.join(dirs.lockDir, `${hash}.lock`);
    const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);

    fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${reg.deviceId}\nAGENT_TOKEN=${reg.token}\n`);

    // --- E1: Real register-health-monitor-task.ps1 registration contract ---
    const regScriptPath = path.join(dirs.launcherDir, 'register-health-monitor-task.ps1');
    const noConfirm = runPs51(`& '${regScriptPath}' -LauncherDir '${dirs.launcherDir}' -TaskName '${regTaskName}'`);
    assert.notStrictEqual(noConfirm.status, 0, 'Must fail without -ConfirmInstall');

    const withConfirm = runPs51(`& '${regScriptPath}' -LauncherDir '${dirs.launcherDir}' -TaskName '${regTaskName}' -ConfirmInstall`);
    assert.strictEqual(withConfirm.status, 0, withConfirm.stderr);

    const regMeta = getTaskMeta(regTaskName);
    assert.ok(regMeta);
    assert.strictEqual(regMeta.logonType, 'Interactive');
    assert.strictEqual(regMeta.runLevel, 'Limited');
    assert.strictEqual(regMeta.multipleInstances, 'IgnoreNew');
    assert.strictEqual(regMeta.interval, 'PT1M');
    assert.ok(regMeta.arguments.includes(path.join(dirs.launcherDir, 'monitor-agent-health.js')));

    const dupConfirm = runPs51(`& '${regScriptPath}' -LauncherDir '${dirs.launcherDir}' -TaskName '${regTaskName}' -ConfirmInstall`);
    assert.notStrictEqual(dupConfirm.status, 0, 'Duplicate registration must not overwrite');
    unregisterExactTask(regTaskName);
    assert.strictEqual(getTaskMeta(regTaskName), null);
    record('F08-E-REG', 'register-health-monitor-task.ps1 Contract & Task Settings', 'PASS', `Interval=${regMeta.interval}, LogonType=${regMeta.logonType}, RunLevel=${regMeta.runLevel}, MultipleInstances=${regMeta.multipleInstances}`);

    // --- E2: Real Scheduled Task execution in isolated environment (1-minute trigger) ---
    const d1 = spawn(process.execPath, [DAEMON_SCRIPT], { env: buildEnv(dirs), stdio: 'ignore', windowsHide: true });
    spawned.push(d1);
    await waitFor(async () => {
      if (!fs.existsSync(controlPath)) return false;
      const st = await invokeIpc(dirs, ['status', '--device-id', reg.deviceId]);
      return st.data.ok && st.data.gatewayConnection?.recentAck === true;
    }, 60000);

    const cmdArgs = [
      '/c',
      `set "USERPROFILE=${dirs.homeDir}" && set "HOME=${dirs.homeDir}" && set "DEVSPACE_RELEASE_DIR=${VNEXT_ROOT}" && set "DEVSPACE_CONFIG_DIR=${dirs.configDir}" && set "DEVSPACE_LOG_DIR=${dirs.logDir}" && set "DEVSPACE_AGENT_LOCK_DIR=${dirs.lockDir}" && set "DEVSPACE_AGENT_CONTROL_DIR=${dirs.controlDir}" && "${process.execPath}" "${path.join(dirs.launcherDir, 'monitor-agent-health.js')}"`
    ].join(' ');

    const regExec = runPs51(`
      $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
      $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '${cmdArgs.replace(/'/g, "''")}' -WorkingDirectory '${dirs.launcherDir.replace(/'/g, "''")}'
      $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(12) -RepetitionInterval (New-TimeSpan -Minutes 1)
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
      $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
      Register-ScheduledTask -TaskName '${execTaskName}' -TaskPath '\\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
    `);
    assert.strictEqual(regExec.status, 0, regExec.stderr);

    let firstRunTime = null;
    await waitFor(() => {
      const m = getTaskMeta(execTaskName);
      if (m && m.state !== 'Running' && m.lastTaskResult !== 267009 && fs.existsSync(monitorReportPath)) {
        firstRunTime = m.lastRunTime;
        return m.lastTaskResult === 0;
      }
      return false;
    }, 45000, 1000);

    await waitFor(() => {
      const m = getTaskMeta(execTaskName);
      return m && m.state !== 'Running' && m.lastTaskResult !== 267009 && m.lastRunTime !== firstRunTime;
    }, 85000, 2000);

    const healthyMeta = getTaskMeta(execTaskName);
    const healthyReport = JSON.parse(fs.readFileSync(monitorReportPath, 'utf8'));
    assert.strictEqual(healthyMeta.lastTaskResult, 0);
    assert.strictEqual(healthyReport.phase, 'HEALTHY');
    assert.strictEqual(healthyReport.reason, 'RECENT_GATEWAY_ACK');
    record('F08-E-PERIODIC-HEALTHY', '1-Min Periodic Scheduled Task Trigger & Healthy Status', 'PASS', `run1=${firstRunTime}, run2=${healthyMeta.lastRunTime}, exit=${healthyMeta.lastTaskResult}, phase=${healthyReport.phase}`);

    // --- E3: MultipleInstances IgnoreNew behavior check ---
    const runTwiceRes = runPs51(`
      Start-ScheduledTask -TaskName '${execTaskName}' -TaskPath '\\'
      Start-ScheduledTask -TaskName '${execTaskName}' -TaskPath '\\'
      $t = Get-ScheduledTask -TaskName '${execTaskName}' -TaskPath '\\'
      [string]$t.Settings.MultipleInstances
    `);
    assert.strictEqual(runTwiceRes.status, 0, runTwiceRes.stderr);
    assert.strictEqual(runTwiceRes.stdout.trim(), 'IgnoreNew');
    await waitFor(() => {
      const m = getTaskMeta(execTaskName);
      return m && m.state !== 'Running' && m.lastTaskResult !== 267009;
    }, 45000, 500);
    const ignoreNewMeta = getTaskMeta(execTaskName);
    // Note: 0x800710E0 (2147946720) occurs if the 2nd Start-ScheduledTask happens while the 1st is running, or 0 if finished cleanly
    assert.ok(ignoreNewMeta.lastTaskResult === 0 || ignoreNewMeta.lastTaskResult === 2147946720, `Unexpected result: ${ignoreNewMeta.lastTaskResult}`);
    record('F08-E-IGNORE-NEW', 'Scheduled Task MultipleInstances=IgnoreNew Verified', 'PASS', `MultipleInstances=${runTwiceRes.stdout.trim()}, lastTaskResult=${ignoreNewMeta.lastTaskResult}`);

    // --- E4: Manual graceful stop -> EXPECTED_STOP (no false alarm) & no auto-restart ---
    const stopRes = await invokeIpc(dirs, ['shutdown', '--device-id', reg.deviceId, '--timeout-ms', '4000']);
    assert.strictEqual(stopRes.data.ok, true);
    await waitFor(() => d1.exitCode !== null, 30000);
    const prevRun = getTaskMeta(execTaskName).lastRunTime;
    assert.strictEqual(runPs51(`Start-ScheduledTask -TaskName '${execTaskName}' -TaskPath '\\'`).status, 0);
    await waitFor(() => {
      const m = getTaskMeta(execTaskName);
      return m && m.state !== 'Running' && m.lastTaskResult !== 267009 && m.lastRunTime !== prevRun;
    }, 45000, 500);
    const stopMeta = getTaskMeta(execTaskName);
    const stopReport = JSON.parse(fs.readFileSync(monitorReportPath, 'utf8'));
    assert.strictEqual(stopMeta.lastTaskResult, 0);
    assert.strictEqual(stopReport.phase, 'EXPECTED_STOP');
    assert.strictEqual(stopReport.reason, 'OPERATOR_STOP');
    assert.strictEqual(fs.existsSync(controlPath), false);
    record('F08-E-EXPECTED-STOP', 'Manual Graceful Stop -> EXPECTED_STOP (No False Alarm, No Restart)', 'PASS', `exit=${stopMeta.lastTaskResult}, phase=${stopReport.phase}, reason=${stopReport.reason}`);

    // --- E5: 5-minute persistent abnormal -> ALERT (simulated 5m timestamp via real Scheduled Task) ---
    fs.unlinkSync(healthPath);
    const prevRun5a = getTaskMeta(execTaskName).lastRunTime;
    assert.strictEqual(runPs51(`Start-ScheduledTask -TaskName '${execTaskName}' -TaskPath '\\'`).status, 0);
    await waitFor(() => {
      const m = getTaskMeta(execTaskName);
      return m && m.state !== 'Running' && m.lastTaskResult !== 267009 && m.lastRunTime !== prevRun5a;
    }, 45000, 500);
    const pendReport = JSON.parse(fs.readFileSync(monitorReportPath, 'utf8'));
    assert.strictEqual(pendReport.phase, 'PENDING');

    pendReport.firstUnhealthyAt = Date.now() - 301_000;
    fs.writeFileSync(monitorReportPath, JSON.stringify(pendReport));
    const prevRun5b = getTaskMeta(execTaskName).lastRunTime;
    assert.strictEqual(runPs51(`Start-ScheduledTask -TaskName '${execTaskName}' -TaskPath '\\'`).status, 0);
    await waitFor(() => {
      const m = getTaskMeta(execTaskName);
      return m && m.state !== 'Running' && m.lastTaskResult !== 267009 && m.lastRunTime !== prevRun5b;
    }, 45000, 500);
    const alertMeta = getTaskMeta(execTaskName);
    const alertReport = JSON.parse(fs.readFileSync(monitorReportPath, 'utf8'));
    assert.strictEqual(alertMeta.lastTaskResult, 1);
    assert.strictEqual(alertReport.phase, 'ALERT');
    assert.strictEqual(alertReport.reason, 'DAEMON_UNAVAILABLE');
    record('F08-E-5M-ALERT', '5-Minute Persistent Unhealthy -> ALERT via Scheduled Task (Simulated 5m Clock)', 'PASS', `exit=${alertMeta.lastTaskResult}, phase=${alertReport.phase}, reason=${alertReport.reason}`);

    // --- E6: Fail-Closed immediate ALERT + never restarts agent + preserves lock & recovery budget ---
    const sentinelLock = JSON.stringify({ pid: 999999, deviceId: reg.deviceId, startedAt: Date.now(), nonce: 'f08e-lock-sentinel' });
    const sentinelBudget = JSON.stringify({ version: 1, count: 2, notBefore: Date.now() + 120000 });
    fs.writeFileSync(lockPath, sentinelLock);
    fs.writeFileSync(recoveryPath, sentinelBudget);
    fs.writeFileSync(healthPath, JSON.stringify({
      version: 1, deviceId: reg.deviceId, instanceId: 'f08e', daemonPid: 999998, workerPid: null,
      phase: 'FAIL_CLOSED', reason: 'POLICY_REJECTED', exitCode: 12, recordedAt: new Date().toISOString()
    }));
    const prevRun6 = getTaskMeta(execTaskName).lastRunTime;
    assert.strictEqual(runPs51(`Start-ScheduledTask -TaskName '${execTaskName}' -TaskPath '\\'`).status, 0);
    await waitFor(() => {
      const m = getTaskMeta(execTaskName);
      return m && m.state !== 'Running' && m.lastTaskResult !== 267009 && m.lastRunTime !== prevRun6;
    }, 45000, 500);
    const fcMeta = getTaskMeta(execTaskName);
    const fcReport = JSON.parse(fs.readFileSync(monitorReportPath, 'utf8'));
    assert.strictEqual(fcMeta.lastTaskResult, 1);
    assert.strictEqual(fcReport.phase, 'ALERT');
    assert.strictEqual(fcReport.reason, 'FAIL_CLOSED');
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), sentinelLock, 'Monitor must never delete lock');
    assert.strictEqual(fs.readFileSync(recoveryPath, 'utf8'), sentinelBudget, 'Monitor must never clear recovery budget');
    assert.strictEqual(fs.existsSync(controlPath), false, 'Monitor must never start/restart agent');
    record('F08-E-FAILCLOSED-NOOP', 'Fail-Closed Immediate ALERT & Zero Lock/Budget/Agent Mutation', 'PASS', `exit=${fcMeta.lastTaskResult}, phase=${fcReport.phase}, lockIntact=true, budgetIntact=true, agentRestarted=false`);
  } finally {
    const u1 = unregisterExactTask(regTaskName);
    const u2 = unregisterExactTask(execTaskName);
    const t1Gone = getTaskMeta(regTaskName) === null;
    const t2Gone = getTaskMeta(execTaskName) === null;
    for (const d of spawned) {
      if (d.exitCode === null && d.signalCode === null) { try { d.kill('SIGKILL'); } catch {} }
    }
    for (const a of server.connectionManager.getConnectedAgents()) { try { a.socket.terminate(); } catch {} }
    await server.stop().catch(() => {});
    await new Promise(r => setTimeout(r, 1000));
    await fs.promises.rm(dirs.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }).catch(() => {});
    console.log(`[CLEANUP] tasksRemoved=${u1 && u2 && t1Gone && t2Gone} (${regTaskName}, ${execTaskName}), dirRemoved=${!fs.existsSync(dirs.root)}`);
  }
  console.log('ALL_F08E_PASSED=' + results.length);
}

main().catch(err => {
  console.error('F08E_FAILED:', err);
  process.exit(1);
});
