import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn, ChildProcess } from 'child_process';
import { GatewayServer } from '../../src/gateway/server';

const VNEXT_ROOT = path.resolve(__dirname, '../..');
const DAEMON_MOD_PATH = path.join(VNEXT_ROOT, 'scripts', 'windows', 'agent-daemon.js');
const BOOT_ID_MOD_PATH = path.join(VNEXT_ROOT, 'scripts', 'windows', 'windows-boot-identity.js');
const RECOVERY_MOD_PATH = path.join(VNEXT_ROOT, 'scripts', 'windows', 'recovery-transaction.js');
const IPC_SEC_MOD_PATH = path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-security.js');
const IS_WINDOWS = process.platform === 'win32';

const { computeBootEpochFingerprint, hashCommandLine } = require(BOOT_ID_MOD_PATH);
const { acquireStartupOwnership } = require(RECOVERY_MOD_PATH);
const { assertPrivateDirectory } = require(IPC_SEC_MOD_PATH);

function makeBoot(num: number, startUtc: string, bootType = 0) {
  const b: any = {
    schemaVersion: 1,
    platform: 'win32',
    arch: process.arch,
    kernelBootRecordId: 300000 + num * 100,
    kernelStartTimeUtc: startUtc,
    kernelBootMode: 0,
    kernelBootTypeRecordId: 300008 + num * 100,
    kernelBootType: bootType,
    eventLogStartRecordId: 299990 + num * 100,
    prefetchBootId: 60 + num
  };
  b.bootEpochFingerprint = computeBootEpochFingerprint(b);
  return b;
}

function createIsolatedDirs(prefix: string) {
  const root = IS_WINDOWS
    ? path.join(os.homedir(), prefix + crypto.randomBytes(10).toString('hex'))
    : fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (IS_WINDOWS) assertPrivateDirectory(root, true);
  const configDir = path.join(root, 'config');
  const logDir = path.join(root, 'logs');
  const homeDir = path.join(root, 'home');
  const lockDir = path.join(homeDir, '.devspace-ultra', 'agent-locks');
  const controlDir = path.join(homeDir, '.devspace-ultra', 'agent-control');
  const backupDir = path.join(homeDir, '.devspace-ultra', 'backups');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspaceDir, { recursive: true });
  assertPrivateDirectory(controlDir, true);
  assertPrivateDirectory(backupDir, true);
  return { root, configDir, logDir, homeDir, lockDir, controlDir, backupDir, workspaceDir };
}

function writeResidualV2State(dirs: ReturnType<typeof createIsolatedDirs>, deviceId: string, bootIdentity: any, options: {
  instanceId?: string;
  daemonPid?: number;
  daemonFt?: string;
  workerPid?: number;
  workerFt?: string;
  healthReason?: string;
  withIpcDir?: boolean;
  nonEmptyIpc?: boolean;
} = {}) {
  const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
  const instanceId = options.instanceId || crypto.randomBytes(16).toString('hex');
  const daemonPid = options.daemonPid ?? 999991;
  const daemonFt = options.daemonFt ?? '134407574736110000';
  const workerPid = options.workerPid ?? 999992;
  const workerFt = options.workerFt ?? '134407574762200000';
  const workerNonce = crypto.randomUUID();

  const daemonLock = {
    schemaVersion: 2,
    deviceId,
    instanceId,
    daemonPid,
    startedAt: Date.now() - 3600_000,
    bootIdentity,
    daemonProcess: {
      pid: daemonPid,
      creationFileTime: daemonFt,
      parentPid: 1,
      executablePath: process.execPath,
      commandLineHash: hashCommandLine('agent-daemon.js')
    },
    workerProcess: {
      pid: workerPid,
      creationFileTime: workerFt,
      nonce: workerNonce
    },
    recoveryState: { recoveredFromInstanceId: null, recoveryJournalId: null, recoveredAt: null }
  };
  fs.writeFileSync(path.join(dirs.controlDir, `${hash}.daemon.lock`), JSON.stringify(daemonLock), { mode: 0o600 });

  const control = {
    schemaVersion: 2,
    daemonPid,
    daemonCreationFileTime: daemonFt,
    agentPid: workerPid,
    workerCreationFileTime: workerFt,
    deviceId,
    user: 'isolated-user',
    ipcEndpoint: IS_WINDOWS ? path.join(dirs.controlDir, `${hash}.${instanceId}.ipc`) : path.join(dirs.controlDir, `test-${hash.slice(0, 16)}.sock`),
    ipcTransport: IS_WINDOWS ? 'mailbox' : 'socket',
    instanceId,
    ipcSecret: crypto.randomBytes(32).toString('hex'),
    releaseDir: VNEXT_ROOT,
    configDir: dirs.configDir,
    lockPath: path.join(dirs.lockDir, `${hash}.lock`),
    bootEpochFingerprint: bootIdentity.bootEpochFingerprint,
    startedAt: daemonLock.startedAt
  };
  fs.writeFileSync(path.join(dirs.controlDir, `${hash}.control.json`), JSON.stringify(control), { mode: 0o600 });

  const health = {
    version: 1,
    deviceId,
    instanceId,
    daemonPid,
    workerPid,
    phase: 'WORKER_RUNNING',
    reason: options.healthReason || 'LOCAL_LOCK_CONFIRMED',
    exitCode: null,
    recordedAt: new Date(Date.now() - 60_000).toISOString()
  };
  const healthPath = path.join(dirs.controlDir, `${hash}.health.json`);
  fs.writeFileSync(healthPath, JSON.stringify(health), { mode: 0o600 });

  const workerLock = {
    schemaVersion: 2,
    pid: workerPid,
    deviceId,
    startedAt: daemonLock.startedAt,
    nonce: workerNonce,
    creationFileTime: workerFt,
    bootEpochFingerprint: bootIdentity.bootEpochFingerprint,
    daemonInstanceId: instanceId
  };
  fs.writeFileSync(path.join(dirs.lockDir, `${hash}.lock`), JSON.stringify(workerLock), { mode: 0o600 });

  if (options.withIpcDir) {
    const mb = path.join(dirs.controlDir, `${hash}.${instanceId}.ipc`);
    assertPrivateDirectory(mb, true);
    if (options.nonEmptyIpc) {
      fs.writeFileSync(path.join(mb, 'leftover.json'), '{"a":1}', { mode: 0o600 });
    }
  }
  return { hash, instanceId, healthPath, healthRaw: JSON.stringify(health) };
}

function buildSubprocessEnv(dirs: ReturnType<typeof createIsolatedDirs>, extra: Record<string, string> = {}) {
  const overrides: Record<string, string> = {
    USERPROFILE: dirs.homeDir,
    HOME: dirs.homeDir,
    DEVSPACE_RELEASE_DIR: VNEXT_ROOT,
    DEVSPACE_CONFIG_DIR: dirs.configDir,
    DEVSPACE_LOG_DIR: dirs.logDir,
    DEVSPACE_AGENT_LOCK_DIR: dirs.lockDir,
    DEVSPACE_AGENT_CONTROL_DIR: dirs.controlDir,
    DEVSPACE_AGENT_BACKUP_DIR: dirs.backupDir,
    ...extra
  };
  const keys = new Set(Object.keys(overrides).map(k => k.toUpperCase()));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !keys.has(k.toUpperCase()) && !/^(DEVSPACE_|AGENT_|GATEWAY_URL$)/i.test(k)));
  return { ...inherited, ...overrides };
}

function spawnDaemonWithProbeScript(dirs: ReturnType<typeof createIsolatedDirs>, probeSpec: {
  bootIdentity: any;
  anchorOk?: boolean;
  deadPids?: number[];
  reusedPids?: Record<number, string>;
  alivePids?: Record<number, { ft: string; exe: string; cmdHash: string }>;
  indeterminatePids?: number[];
  captureReadyHwndFile?: string;
  watcherExePath?: string;
  hardKillAtStage?: 'AFTER_PREFLIGHT_VERIFIED' | 'DURING_ARCHIVING_RESIDUALS' | 'AFTER_ARCHIVED' | 'AFTER_SPAWNING_WORKER' | 'BEFORE_COMMIT' | 'AFTER_COMMIT';
  hardKillMarkerFile?: string;
  triggerOsShutdownSignalFile?: string;
  fixtureSlowWritePreload?: string;
}, extraEnv: Record<string, string> = {}): ChildProcess {
  const runnerPath = path.join(dirs.root, `run-daemon-${crypto.randomBytes(4).toString('hex')}.js`);
  const script = `
    const fs = require('fs');
    const path = require('path');
    const { hashCommandLine, probeProcessIdentity: realProbeProcessIdentity, probeSelfProcessIdentity: realProbeSelfProcessIdentity } = require(${JSON.stringify(BOOT_ID_MOD_PATH)});
    const spec = ${JSON.stringify(probeSpec)};
    // Only this disposable test subprocess injects a delay into its exact worker.
    // Keep the real production CLI and hostExecutionBlocked policy unchanged.
    if (spec.fixtureSlowWritePreload) {
      const cp = require('child_process');
      const originalSpawn = cp.spawn;
      const entry = path.join(${JSON.stringify(VNEXT_ROOT)}, 'dist', 'cli', 'agent-cli.js');
      cp.spawn = function(exe, args, options) {
        if (exe === process.execPath && Array.isArray(args) && args[0] === entry) {
          return originalSpawn.call(this, exe, ['--require', spec.fixtureSlowWritePreload, ...args], options);
        }
        return originalSpawn.apply(this, arguments);
      };
    }
    const { runDaemon } = require(${JSON.stringify(DAEMON_MOD_PATH)});
    const selfProc = process.platform === 'win32'
      ? realProbeSelfProcessIdentity()
      : {
          pid: process.pid,
          creationFileTime: '13440849999' + String(process.pid).padStart(7, '0').slice(0, 7),
          parentPid: process.ppid,
          executablePath: process.execPath,
          commandLineHash: hashCommandLine(process.argv.join(' '))
        };
    function hardKillSelf(stage) {
      if (spec.hardKillMarkerFile) {
        try { fs.writeFileSync(spec.hardKillMarkerFile, stage); } catch {}
      }
      process.kill(process.pid, 'SIGKILL');
    }
    const overrides = {
      bootProbe: () => spec.bootIdentity,
      checkPriorAnchorContinuity: () => ({ ok: spec.anchorOk !== false, reason: spec.anchorOk === false ? 'EVENT_LOG_CLEARED_SINCE_PREVIOUS_BOOT' : undefined }),
      selfProcessProbe: () => selfProc,
      processProbe: (pid) => {
        if (pid === process.pid) return { status: 'FOUND', ...selfProc };
        if (spec.indeterminatePids && spec.indeterminatePids.includes(pid)) return { status: 'INDETERMINATE', reason: 'ACCESS_DENIED' };
        if (spec.deadPids && spec.deadPids.includes(pid)) return { status: 'ABSENT' };
        if (spec.reusedPids && spec.reusedPids[pid]) return { status: 'FOUND', pid, creationFileTime: spec.reusedPids[pid], parentPid: 1, executablePath: 'C:\\\\Windows\\\\System32\\\\notepad.exe', commandLineHash: hashCommandLine('notepad.exe') };
        if (spec.alivePids && spec.alivePids[pid]) return { status: 'FOUND', pid, creationFileTime: spec.alivePids[pid].ft, parentPid: 1, executablePath: spec.alivePids[pid].exe, commandLineHash: spec.alivePids[pid].cmdHash };
        if (process.platform === 'win32') return realProbeProcessIdentity(pid);
        try { process.kill(pid, 0); return { status: 'FOUND', pid, creationFileTime: '13440850000' + String(pid).padStart(7, '0').slice(0, 7), parentPid: process.pid, executablePath: process.execPath, commandLineHash: hashCommandLine('') }; } catch { return { status: 'ABSENT' }; }
      },
      ...(spec.watcherExePath ? { watcherExePath: spec.watcherExePath } : {}),
      ...(spec.captureReadyHwndFile ? {
        onWatcherReady: (info) => { fs.writeFileSync(spec.captureReadyHwndFile, JSON.stringify(info)); }
      } : {}),
      ...(spec.hardKillAtStage && ['AFTER_PREFLIGHT_VERIFIED', 'DURING_ARCHIVING_RESIDUALS', 'AFTER_ARCHIVED', 'AFTER_SPAWNING_WORKER'].includes(spec.hardKillAtStage) ? {
        faultHook: (hitStage) => { if (hitStage === spec.hardKillAtStage) hardKillSelf(hitStage); }
      } : {}),
      ...(spec.hardKillAtStage === 'BEFORE_COMMIT' ? {
        beforeCommitHook: () => hardKillSelf('BEFORE_COMMIT')
      } : {}),
      ...(spec.hardKillAtStage === 'AFTER_COMMIT' ? {
        afterCommitHook: () => hardKillSelf('AFTER_COMMIT')
      } : {}),
      ...(spec.triggerOsShutdownSignalFile ? {
        startShutdownWatcher: ({ onOsShutdown }) => {
          const timer = setInterval(() => {
            if (fs.existsSync(spec.triggerOsShutdownSignalFile)) {
              clearInterval(timer);
              onOsShutdown(3500);
            }
          }, 50);
          return { notifyDrainComplete: () => {}, stop: () => clearInterval(timer) };
        }
      } : {})
    };
    runDaemon(overrides).catch((err) => { console.error(err); process.exitCode = 0; });
  `;
  fs.writeFileSync(runnerPath, script);
  return spawn(process.execPath, [runnerPath], {
    env: buildSubprocessEnv(dirs, extraEnv),
    stdio: 'ignore',
    windowsHide: true
  });
}

function cleanupSpawnedAndDir(spawned: ChildProcess[], rootDir: string) {
  for (const d of spawned) {
    if (d.exitCode === null && d.pid) {
      if (IS_WINDOWS) {
        try { execFileSync('taskkill.exe', ['/T', '/F', '/PID', String(d.pid)], { stdio: 'ignore', windowsHide: true }); } catch {}
      } else {
        try { d.kill('SIGKILL'); } catch {}
      }
    }
  }
  if (rootDir) {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 25, retryDelay: 120 });
    } catch {}
  }
}

function dumpDirsDiagnostics(label: string, dirs: ReturnType<typeof createIsolatedDirs>) {
  try {
    console.error(`[DIAG ${label}] controlDir:`, fs.existsSync(dirs.controlDir) ? fs.readdirSync(dirs.controlDir) : 'missing');
    if (fs.existsSync(dirs.logDir)) {
      for (const f of fs.readdirSync(dirs.logDir)) {
        console.error(`[DIAG ${label}] log/${f}:\n` + fs.readFileSync(path.join(dirs.logDir, f), 'utf8').slice(-2500));
      }
    }
    if (fs.existsSync(dirs.controlDir)) {
      for (const f of fs.readdirSync(dirs.controlDir)) {
        if (f.endsWith('.json')) {
          // Never print IPC secrets or recovery tickets, even from a disposable fixture.
          const record = JSON.parse(fs.readFileSync(path.join(dirs.controlDir, f), 'utf8'));
          const safe = JSON.stringify(record, (key, value) => /secret|token|ticket|nonce|proof/i.test(key) ? '[REDACTED]' : value);
          console.error(`[DIAG ${label}] control/${f}:`, safe);
        }
      }
    }
  } catch (e) { console.error('[DIAG ERR]', e); }
}

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 15000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function ensureNativeShutdownWatcherBuilt(): string {
  const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
  const watcherExe = path.join(VNEXT_ROOT, 'dist', 'windows', `shutdown-watcher-${archTag}.exe`);
  if (!fs.existsSync(watcherExe)) {
    const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR || 'C:\\Windows';
    const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(VNEXT_ROOT, 'scripts', 'windows', 'build-shutdown-watcher.ps1'),
      '-Arch', archTag
    ], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  }
  return watcherExe;
}

export async function runIssue31LocalRecoveryAndShutdownTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      passed++;
    } catch (err) {
      console.error(`Issue31 Local/Shutdown Test FAILED (${name}):`, err);
      failed++;
    }
  }

  // 1. Cross-boot recovery E2E (PID reuse, empty .ipc archival, preserved old health & session-recovery cooldown, exact worker FILETIME on win32)
  await test('Cross-boot recovery archives residuals, preserves budget, verifies exact worker FILETIME, commits journal before task poll', async () => {
    const dirs = createIsolatedDirs('dsu-r1-');
    const port = 32500 + Math.floor(Math.random() * 1000);
    const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'i31-local-test-master-secret-32c!' });
    const spawned: ChildProcess[] = [];
    try {
      await server.start();
      const dev = server.authManager.registerDevice('RecDev1', 'windows', ['local:read', 'local:read_file'], 'i31-rec-dev1');
      fs.writeFileSync(path.join(dirs.configDir, 'projects.json'), JSON.stringify({
        projects: [{ projectId: 'p1', displayName: 'P1', root: dirs.workspaceDir, permissions: { read: true, write: false, test: false, build: false, hostExecution: false } }]
      }));
      fs.writeFileSync(path.join(dirs.workspaceDir, 'hello.txt'), 'boot-recovery-ok');
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\nLOCAL_PROJECTS_CONFIG=projects.json\n`);

      const boot1 = makeBoot(1, '2026-12-01T00:00:00.0000000Z', 0);
      const boot2 = makeBoot(2, '2026-12-03T09:39:59.3555894Z', 0);
      const resInfo = writeResidualV2State(dirs, dev.deviceId, boot1, {
        daemonPid: 888881,
        daemonFt: '134407574736110000',
        withIpcDir: true
      });
      // Seed .session-recovery.json with active short cooldown (2.5s) -> must NOT be cleared!
      const budgetPath = path.join(dirs.controlDir, `${resInfo.hash}.session-recovery.json`);
      fs.writeFileSync(budgetPath, JSON.stringify({ version: 1, count: 1, notBefore: Date.now() + 2500 }), { mode: 0o600 });

      const queuedTask = server.taskStore.createTask({
        backend: 'local', capability: 'local:read_file', targetDeviceId: dev.deviceId, payload: { projectId: 'p1', relativePath: 'hello.txt' }
      });

      const daemon = spawnDaemonWithProbeScript(dirs, {
        bootIdentity: boot2,
        reusedPids: { 888881: '134408999999999999' }
      });
      spawned.push(daemon);

      await waitFor(() => server.taskStore.getTask(queuedTask.taskId)?.status === 'succeeded', IS_WINDOWS ? 90000 : 15000);
      assert.strictEqual(fs.existsSync(budgetPath), true, 'Session recovery budget must never be deleted');
      assert.strictEqual(JSON.parse(fs.readFileSync(budgetPath, 'utf8')).count, 1);

      // Verify Schema v2 ownership fields & exact 64-bit worker creationFileTime on Windows!
      const newOwner = JSON.parse(fs.readFileSync(path.join(dirs.controlDir, `${resInfo.hash}.daemon.lock`), 'utf8'));
      const newControl = JSON.parse(fs.readFileSync(path.join(dirs.controlDir, `${resInfo.hash}.control.json`), 'utf8'));
      const newWorkerLock = JSON.parse(fs.readFileSync(path.join(dirs.lockDir, `${resInfo.hash}.lock`), 'utf8'));
      assert.strictEqual(newOwner.schemaVersion, 2);
      assert.strictEqual(newOwner.daemonPid, newOwner.daemonProcess.pid);
      assert.strictEqual(newControl.schemaVersion, 2);
      assert.strictEqual(newControl.agentPid, newWorkerLock.pid);
      assert.strictEqual(newWorkerLock.schemaVersion, 2);
      if (IS_WINDOWS) {
        const actualWorkerFt = execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `(Get-Process -Id ${newWorkerLock.pid} -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString()`
        ], { encoding: 'utf8', windowsHide: true }).trim();
        assert.strictEqual(newWorkerLock.creationFileTime, actualWorkerFt, 'Worker .lock creationFileTime MUST match exact OS 64-bit FILETIME of worker PID');
        assert.strictEqual(newOwner.workerProcess.creationFileTime, actualWorkerFt);
      }

      // Verify residuals moved to backupDir & old health.json preserved intact inside backupDir!
      const backupEntries = fs.readdirSync(dirs.backupDir).filter(n => n.startsWith('reboot-recovery-'));
      assert.strictEqual(backupEntries.length, 1);
      const bDir = path.join(dirs.backupDir, backupEntries[0]);
      assert.strictEqual(fs.readFileSync(path.join(bDir, 'agent-control', `${resInfo.hash}.health.json`), 'utf8'), resInfo.healthRaw);
      assert.strictEqual(fs.existsSync(path.join(bDir, 'recovery-journal.committed.json')), true);
      const committedJournal = JSON.parse(fs.readFileSync(path.join(bDir, 'recovery-journal.committed.json'), 'utf8'));
      assert.strictEqual(committedJournal.state, 'COMMITTED');
      assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${resInfo.hash}.recovery.lock`)), false);

      // Clean shutdown via IPC
      execFileSync(process.execPath, [path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'), 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
        env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true
      });
      await waitFor(() => daemon.exitCode !== null, 15000);
    } catch (e) {
      dumpDirsDiagnostics('Test1', dirs);
      throw e;
    } finally {
      for (const a of server.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
      await server.stop().catch(() => {});
      cleanupSpawnedAndDir(spawned, dirs.root);
    }
  });

  // 2. Fail-closed safety matrix: Same-boot, BootType=1/2, Legacy v1, Corrupt JSON, Unknown .tmp, Non-empty .ipc, EXDEV, Indeterminate PID, Log clear, Live owner
  await test('Fail-closed safety checks preserve old health.json and residuals on all invalid states', async () => {
    const boot1 = makeBoot(1, '2026-12-01T00:00:00.0000000Z', 0);
    const boot2 = makeBoot(2, '2026-12-03T09:39:59.3555894Z', 0);
    const selfProc = {
      pid: process.pid, creationFileTime: '134408499990000001', parentPid: 1,
      executablePath: process.execPath, commandLineHash: hashCommandLine('test')
    };

    const cases = [
      'same-boot', 'fast-startup-boot1', 'hibernate-boot2', 'legacy-v1',
      'corrupt-json', 'unknown-tmp', 'non-empty-ipc', 'indeterminate-pid',
      'exdev', 'event-log-cleared', 'live-prior-worker'
    ] as const;

    for (const c of cases) {
      const dirs = createIsolatedDirs('dsu-fc-');
      const deviceId = `fc-${c}`;
      const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
      try {
        let info: any = null;
        if (c === 'legacy-v1') {
          fs.writeFileSync(path.join(dirs.controlDir, `${hash}.daemon.lock`), JSON.stringify({ daemonPid: 999991, deviceId, instanceId: 'abc', startedAt: Date.now() }), { mode: 0o600 });
        } else if (c === 'corrupt-json') {
          fs.writeFileSync(path.join(dirs.controlDir, `${hash}.daemon.lock`), '{corrupt_json', { mode: 0o600 });
        } else {
          info = writeResidualV2State(dirs, deviceId, boot1, { withIpcDir: c === 'non-empty-ipc', nonEmptyIpc: c === 'non-empty-ipc' });
          if (c === 'unknown-tmp') {
            fs.writeFileSync(path.join(dirs.controlDir, `${hash}.control.json.123.tmp`), '{"partial":true}', { mode: 0o600 });
          }
        }

        const targetBoot = c === 'same-boot'
          ? boot1
          : c === 'fast-startup-boot1'
            ? makeBoot(2, '2026-12-03T09:39:59.3555894Z', 1)
            : c === 'hibernate-boot2'
              ? makeBoot(2, '2026-12-03T09:39:59.3555894Z', 2)
              : boot2;

        const prevRename = fs.renameSync;
        const renameOverride = c === 'exdev'
          ? (src: string, dst: string) => {
              if (src.includes(hash) && dst.includes('reboot-recovery-')) {
                const e: any = new Error('EXDEV'); e.code = 'EXDEV'; throw e;
              }
              return prevRename(src, dst);
            }
          : undefined;

        const res = await acquireStartupOwnership({
          controlDir: dirs.controlDir,
          lockDir: dirs.lockDir,
          deviceId,
          deviceHash: hash,
          instanceId: crypto.randomBytes(16).toString('hex'),
          gatewayUrl: 'ws://127.0.0.1:1/ws/agent',
          agentToken: 'dummy-token'
        }, {
          bootProbe: () => targetBoot,
          checkPriorAnchorContinuity: () => c === 'event-log-cleared'
            ? { ok: false, reason: 'EVENT_LOG_CLEARED_SINCE_PREVIOUS_BOOT' }
            : { ok: true },
          selfProcessProbe: () => selfProc,
          processProbe: (pid: number) => {
            if (c === 'indeterminate-pid' && pid === 999991) return { status: 'INDETERMINATE', reason: 'ACCESS_DENIED' };
            if (c === 'live-prior-worker' && pid === 999992) {
              return { status: 'FOUND', pid: 999992, creationFileTime: '134407574762200000', parentPid: 999991, executablePath: process.execPath, commandLineHash: hashCommandLine('agent-cli.js') };
            }
            return { status: 'ABSENT' };
          },
          ...(renameOverride ? { renameSync: renameOverride } : {}),
          httpPostJson: async () => ({ status: 200, data: { admitted: true, recoveryTicket: 't'.repeat(40), recoveryEpoch: 1, expiresAt: Date.now() + 30000 } })
        });

        assert.strictEqual(res.ok, false, `Case ${c} MUST fail closed`);
        if (info) {
          assert.strictEqual(fs.readFileSync(info.healthPath, 'utf8'), info.healthRaw, `Case ${c} must NEVER overwrite old owner's health.json`);
          if (c !== 'live-prior-worker') {
            assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${hash}.recovery-diagnostic.json`)), true, `Case ${c} writes separate diagnostic`);
          }
        }
      } finally {
        fs.rmSync(dirs.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    }
  });

  // 3. Interrupted Recovery Journal crash recovery across ALL stages + no fall-through to normal startup
  await test('Interrupted recovery journal resumes idempotently across stages without bypassing Gateway', async () => {
    const boot1 = makeBoot(1, '2026-12-01T00:00:00.0000000Z', 0);
    const boot2 = makeBoot(2, '2026-12-03T09:39:59.3555894Z', 0);
    const selfProc = {
      pid: 70001, creationFileTime: '134408499990000001', parentPid: 1,
      executablePath: process.execPath, commandLineHash: hashCommandLine('daemon')
    };

    for (const stage of ['AFTER_PREFLIGHT_VERIFIED', 'DURING_ARCHIVING_RESIDUALS', 'AFTER_ARCHIVED', 'AFTER_SPAWNING_WORKER'] as const) {
      const dirs = createIsolatedDirs('dsu-j3-');
      const port = 33500 + Math.floor(Math.random() * 1000);
      const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'i31-jcrash-master-secret-32chars!' });
      try {
        await server.start();
        const dev = server.authManager.registerDevice('JCrash', 'windows', ['local:read', 'local:read_file'], `jcrash-${stage}`);
        const resInfo = writeResidualV2State(dirs, dev.deviceId, boot1, { withIpcDir: true });
        fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

        const instA = crypto.randomBytes(16).toString('hex');
        const prevBackupRoot = process.env.DEVSPACE_AGENT_BACKUP_DIR;
        process.env.DEVSPACE_AGENT_BACKUP_DIR = dirs.backupDir;
        try {
          const crashRes = await acquireStartupOwnership({
            controlDir: dirs.controlDir,
            lockDir: dirs.lockDir,
            deviceId: dev.deviceId,
            deviceHash: resInfo.hash,
            instanceId: instA,
            gatewayUrl: `http://127.0.0.1:${port}/ws/agent`,
            agentToken: dev.token
          }, {
            bootProbe: () => boot2,
            checkPriorAnchorContinuity: () => ({ ok: true }),
            selfProcessProbe: () => selfProc,
            processProbe: () => ({ status: 'ABSENT' }),
            faultHook: (hitStage: string) => {
              if (hitStage === stage) throw new Error(`INJECTED_CRASH_${stage}`);
            }
          });
          assert.strictEqual(crashRes.ok, false);
          assert.strictEqual(crashRes.reason, `INJECTED_CRASH_${stage}`);
        } finally {
          if (prevBackupRoot === undefined) delete process.env.DEVSPACE_AGENT_BACKUP_DIR;
          else process.env.DEVSPACE_AGENT_BACKUP_DIR = prevBackupRoot;
        }

        // Verify .recovery-journal.json still exists (recoveryRequired=true even if old locks were moved!)
        const journalPath = path.join(dirs.controlDir, `${resInfo.hash}.recovery-journal.json`);
        assert.strictEqual(fs.existsSync(journalPath), true, `Journal must remain after crash at ${stage}`);
        const jData = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
        assert.strictEqual(jData.recoveryRequired, true);

        // Resume with a new daemon subprocess -> MUST go through RECOVERY (epoch 2 via supersede) and NOT normal startup!
        const daemon = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot2 });
        try {
          await waitFor(() => server.connectionManager.getConnectedAgents().length === 1 && !fs.existsSync(journalPath), IS_WINDOWS ? 90000 : 15000);
          assert.strictEqual(fs.existsSync(journalPath), false, 'Committed journal archived into backupDir');
          execFileSync(process.execPath, [path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'), 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '3000', '--json'], {
            env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 25000, windowsHide: true
          });
          await waitFor(() => daemon.exitCode !== null, 15000);
        } catch (e) {
          dumpDirsDiagnostics(`Test3-${stage}`, dirs);
          throw e;
        } finally {
          cleanupSpawnedAndDir([daemon], '');
        }
      } finally {
        for (const a of server.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await server.stop().catch(() => {});
        cleanupSpawnedAndDir([], dirs.root);
      }
    }
  });

  // 4. Gateway unreachable monotonic wait (transient retries, leaves locks untouched) vs immediate stop on security denial + concurrent daemon race
  await test('Gateway monotonic retry budget, immediate security deny, and concurrent startup race', async () => {
    const boot1 = makeBoot(1, '2026-12-01T00:00:00.0000000Z', 0);
    const boot2 = makeBoot(2, '2026-12-03T09:39:59.3555894Z', 0);
    const selfProc = {
      pid: process.pid, creationFileTime: '134408499990000002', parentPid: 1,
      executablePath: process.execPath, commandLineHash: hashCommandLine('daemon')
    };

    const dirs = createIsolatedDirs('dsu-mn-');
    try {
      const info = writeResidualV2State(dirs, 'mono-dev', boot1);
      let clockMs = 0;
      let calls = 0;
      const res = await acquireStartupOwnership({
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        deviceId: 'mono-dev',
        deviceHash: info.hash,
        instanceId: crypto.randomBytes(16).toString('hex'),
        gatewayUrl: 'ws://127.0.0.1:1/ws/agent',
        agentToken: 'tok'
      }, {
        bootProbe: () => boot2,
        checkPriorAnchorContinuity: () => ({ ok: true }),
        selfProcessProbe: () => selfProc,
        processProbe: () => ({ status: 'ABSENT' }),
        maxPreflightWaitMs: 5000,
        monotonicNow: () => clockMs,
        sleep: async (ms: number) => { clockMs += ms; },
        httpPostJson: async () => { calls++; return { status: 503, data: { error: 'UNAVAILABLE' } }; }
      });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.reason, 'GATEWAY_UNAVAILABLE_RECOVERY_DEFERRED');
      assert.ok(calls >= 2, 'Must retry transient 503 within monotonic budget');
      assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${info.hash}.daemon.lock`)), true, 'Residuals untouched when deferred');

      // Explicit 403 security denial stops IMMEDIATELY without retry
      let secCalls = 0;
      const resSec = await acquireStartupOwnership({
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        deviceId: 'mono-dev',
        deviceHash: info.hash,
        instanceId: crypto.randomBytes(16).toString('hex'),
        gatewayUrl: 'ws://127.0.0.1:1/ws/agent',
        agentToken: 'tok'
      }, {
        bootProbe: () => boot2,
        checkPriorAnchorContinuity: () => ({ ok: true }),
        selfProcessProbe: () => selfProc,
        processProbe: () => ({ status: 'ABSENT' }),
        maxPreflightWaitMs: 120000,
        monotonicNow: () => 0,
        sleep: async () => { throw new Error('Must NOT sleep/retry on explicit 403'); },
        httpPostJson: async () => { secCalls++; return { status: 403, data: { reason: 'DEVICE_REVOKED_OR_KILL_SWITCH' } }; }
      });
      assert.strictEqual(resSec.ok, false);
      assert.strictEqual(secCalls, 1);
    } finally {
      fs.rmSync(dirs.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }

    // Concurrent startup race on cross-boot residuals -> single winner, loser exits 0
    const dirsRace = createIsolatedDirs('dsu-rc-');
    const portRace = 34500 + Math.floor(Math.random() * 1000);
    const serverRace = new GatewayServer({ port: portRace, host: '127.0.0.1', storageDir: path.join(dirsRace.root, 'gw'), masterSecret: 'i31-race-master-secret-32chars!!' });
    const spawnedRace: ChildProcess[] = [];
    try {
      await serverRace.start();
      const dev = serverRace.authManager.registerDevice('RaceDev', 'windows', ['local:read', 'local:read_file'], 'i31-race-dev');
      writeResidualV2State(dirsRace, dev.deviceId, boot1);
      fs.writeFileSync(path.join(dirsRace.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${portRace}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

      const d1 = spawnDaemonWithProbeScript(dirsRace, { bootIdentity: boot2 });
      const d2 = spawnDaemonWithProbeScript(dirsRace, { bootIdentity: boot2 });
      spawnedRace.push(d1, d2);

      await waitFor(() => (d1.exitCode !== null || d2.exitCode !== null) && serverRace.connectionManager.getConnectedAgents().length === 1, IS_WINDOWS ? 90000 : 15000);
      const loser = d1.exitCode !== null ? d1 : d2;
      const winner = d1.exitCode === null ? d1 : d2;
      assert.strictEqual(loser.exitCode, 0);
      assert.strictEqual(winner.exitCode, null);
      assert.strictEqual(serverRace.connectionManager.getConnectedAgents().length, 1);

      execFileSync(process.execPath, [path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'), 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '3000', '--json'], {
        env: buildSubprocessEnv(dirsRace), encoding: 'utf8', timeout: 25000, windowsHide: true
      });
      await waitFor(() => winner.exitCode !== null, 15000);
    } finally {
      for (const a of serverRace.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
      await serverRace.stop().catch(() => {});
      cleanupSpawnedAndDir(spawnedRace, dirsRace.root);
    }
  });

  // 5. Phase 2D Native Windows Shutdown Watcher (WM_QUERYENDSESSION, cancelled WM_ENDSESSION(FALSE), confirmed WM_ENDSESSION(TRUE) idle & slow mutation drain timeout)
  if (IS_WINDOWS) {
    await test('Native creation FILETIME probe matches OS identity and rejects invalid arguments', async () => {
      const exe = ensureNativeShutdownWatcherBuilt();
      const options = { encoding: 'utf8' as const, windowsHide: true, timeout: 15000 };
      const actual = execFileSync(exe, ['--probe-creation-filetime', String(process.pid)], options).trim();
      const expected = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${process.pid} -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString()`
      ], options).trim();
      assert.match(actual, /^[1-9]\d{16,18}$/);
      assert.strictEqual(actual, expected);
      assert.throws(() => execFileSync(exe, ['--probe-creation-filetime', '0'], options));
      assert.throws(() => execFileSync(exe, ['--probe-creation-filetime', String(process.pid), 'extra'], options));
    });
    await test('Native Windows shutdown-watcher handles WM_QUERYENDSESSION, cancel, drain, and timeout lock retention', async () => {
      const watcherExe = ensureNativeShutdownWatcherBuilt();
      assert.strictEqual(fs.existsSync(watcherExe), true, `Missing native watcher binary at ${watcherExe}`);

      // Scenario A: Idle daemon -> WM_QUERYENDSESSION returns 1 -> WM_ENDSESSION(FALSE) keeps running -> WM_ENDSESSION(TRUE) drains & cleans locks
      const dirsA = createIsolatedDirs('dsu-i31-sw-idle-');
      const portA = 35500 + Math.floor(Math.random() * 1000);
      const serverA = new GatewayServer({ port: portA, host: '127.0.0.1', storageDir: path.join(dirsA.root, 'gw'), masterSecret: 'i31-sw-master-secret-32chars-min!' });
      const spawnedA: ChildProcess[] = [];
      try {
        await serverA.start();
        const dev = serverA.authManager.registerDevice('WatcherIdle', 'windows', ['local:read', 'local:read_file'], 'i31-sw-idle');
        fs.writeFileSync(path.join(dirsA.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${portA}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);
        const readyFile = path.join(dirsA.root, 'watcher-ready.json');
        const daemon = spawnDaemonWithProbeScript(dirsA, {
          bootIdentity: makeBoot(1, '2026-12-03T09:39:59.3555894Z', 0),
          captureReadyHwndFile: readyFile,
          watcherExePath: watcherExe
        });
        spawnedA.push(daemon);

        await waitFor(() => fs.existsSync(readyFile) && serverA.connectionManager.getConnectedAgents().length === 1, 30000);
        const watcherInfo = JSON.parse(fs.readFileSync(readyFile, 'utf8'));

        // Measure memory footprint (< 65 MB vs ~94 MB PowerShell)
        const wsMb = Number(execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `[Math]::Round((Get-Process -Id ${watcherInfo.pid}).WorkingSet64 / 1MB, 2)`
        ], { encoding: 'utf8', windowsHide: true }).trim());
        assert.ok(wsMb > 0 && wsMb < 65, `Expected lightweight native watcher RAM < 65MB, got ${wsMb}MB`);

        // Send WM_QUERYENDSESSION (0x0011) and WM_ENDSESSION(FALSE) (0x0016, 0)
        const msgResult = execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class U32 { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }';` +
          `$q = [U32]::SendMessage([IntPtr]::new([long]${watcherInfo.hwnd}), 0x0011, [IntPtr]::Zero, [IntPtr]::Zero);` +
          `$c = [U32]::SendMessage([IntPtr]::new([long]${watcherInfo.hwnd}), 0x0016, [IntPtr]::Zero, [IntPtr]::Zero);` +
          `Write-Output "$q,$c"`
        ], { encoding: 'utf8', windowsHide: true }).trim();
        assert.strictEqual(msgResult, '1,0');

        // Verify agent stays alive and connected after cancelled shutdown!
        await new Promise(r => setTimeout(r, 800));
        assert.strictEqual(daemon.exitCode, null);
        assert.strictEqual(serverA.connectionManager.getConnectedAgents().length, 1);

        // Now send WM_ENDSESSION(TRUE) (0x0016, 1) -> graceful drain & lock cleanup
        execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class U32 { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }';` +
          `[void][U32]::SendMessage([IntPtr]::new([long]${watcherInfo.hwnd}), 0x0016, [IntPtr]::new(1), [IntPtr]::Zero)`
        ], { encoding: 'utf8', windowsHide: true });

        await waitFor(() => daemon.exitCode !== null, 20000);
        assert.strictEqual(daemon.exitCode, 0);
        const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
        assert.strictEqual(fs.existsSync(path.join(dirsA.lockDir, `${hash}.lock`)), false);
        assert.strictEqual(fs.existsSync(path.join(dirsA.controlDir, `${hash}.daemon.lock`)), false);
      } catch (e) {
        dumpDirsDiagnostics('Test5A', dirsA);
        throw e;
      } finally {
        for (const a of serverA.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await serverA.stop().catch(() => {});
        cleanupSpawnedAndDir(spawnedA, dirsA.root);
      }

      // Scenario B: Slow in-flight mutation during WM_ENDSESSION(TRUE) -> drain timeout retains .lock and STOPPED_UNCLEAN
      const dirsB = createIsolatedDirs('dsu-i31-sw-mut-');
      const portB = 36500 + Math.floor(Math.random() * 1000);
      const serverB = new GatewayServer({ port: portB, host: '127.0.0.1', storageDir: path.join(dirsB.root, 'gw'), masterSecret: 'i31-swmut-master-secret-32chars!' });
      const spawnedB: ChildProcess[] = [];
      try {
        await serverB.start();
        const dev = serverB.authManager.registerDevice('WatcherMut', 'windows', ['local:read', 'local:write', 'local:write_file'], 'i31-sw-mut');
        fs.writeFileSync(path.join(dirsB.configDir, 'projects.json'), JSON.stringify({
          projects: [{
            projectId: 'slow', displayName: 'Slow', root: dirsB.workspaceDir,
            permissions: { read: true, write: true, test: false, build: false, hostExecution: false }
          }]
        }));
        // Exercise an admitted real file mutation and then delay only its result.
        // This models the side-effect-before-terminal-ACK window without enabling
        // arbitrary host execution or replacing the worker/IPC/shutdown logic.
        const preload = path.join(dirsB.root, 'slow-write-preload.cjs');
        const marker = path.join(dirsB.root, 'slow-write-pending');
        fs.writeFileSync(preload, `
          const fs = require('fs');
          const { TaskExecutor } = require(${JSON.stringify(path.join(VNEXT_ROOT, 'dist', 'local-agent', 'task-executor.js'))});
          const original = TaskExecutor.prototype.executeTask;
          TaskExecutor.prototype.executeTask = async function(task, ...args) {
            const result = await original.call(this, task, ...args);
            if (task.capability === 'local:write_file' &&
                task.targetDeviceId === 'i31-sw-mut' &&
                task.payload?.projectId === 'slow' &&
                task.payload?.relativePath === 'running.txt' &&
                task.payload?.content === '1') {
              fs.writeFileSync(${JSON.stringify(marker)}, 'pending', { flag: 'wx' });
              await new Promise(resolve => setTimeout(resolve, 20000));
            }
            return result;
          };
        `);
        fs.writeFileSync(path.join(dirsB.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${portB}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\nLOCAL_PROJECTS_CONFIG=projects.json\n`);
        const readyFile = path.join(dirsB.root, 'watcher-ready-mut.json');
        const daemon = spawnDaemonWithProbeScript(dirsB, {
          bootIdentity: makeBoot(1, '2026-12-03T09:39:59.3555894Z', 0),
          captureReadyHwndFile: readyFile,
          watcherExePath: watcherExe,
          fixtureSlowWritePreload: preload
        }, { DEVSPACE_SHUTDOWN_TIMEOUT_MS: '600' });
        spawnedB.push(daemon);

        await waitFor(() => fs.existsSync(readyFile) && serverB.connectionManager.getConnectedAgents().length === 1, 30000);
        const watcherInfo = JSON.parse(fs.readFileSync(readyFile, 'utf8'));

        const sub = await serverB.taskRouter.routeTaskSubmit({
          backend: 'local', capability: 'local:write_file', targetDeviceId: dev.deviceId, payload: { projectId: 'slow', relativePath: 'running.txt', content: '1' }
        }, ['admin', 'tasks:submit', 'local:read', 'local:write', 'local:write_file'], 'tester');
        await waitFor(() => fs.existsSync(marker) && serverB.taskStore.getTask(sub.taskId)?.status === 'running', 15000);
        assert.strictEqual(fs.readFileSync(path.join(dirsB.workspaceDir, 'running.txt'), 'utf8'), '1');
        assert.strictEqual(serverB.connectionManager.getAgent(dev.deviceId)?.capabilities.includes('local:build_project'), false);

        execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class U32 { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }';` +
          `[void][U32]::SendMessage([IntPtr]::new([long]${watcherInfo.hwnd}), 0x0016, [IntPtr]::new(1), [IntPtr]::Zero)`
        ], { encoding: 'utf8', windowsHide: true });

        await waitFor(() => daemon.exitCode !== null, 20000);
        const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
        assert.strictEqual(fs.existsSync(path.join(dirsB.lockDir, `${hash}.lock`)), true, 'Worker .lock must be retained on OS drain timeout');
        assert.notStrictEqual(serverB.taskStore.getTask(sub.taskId)?.status, 'succeeded');
        const health = JSON.parse(fs.readFileSync(path.join(dirsB.controlDir, `${hash}.health.json`), 'utf8'));
        assert.strictEqual(health.phase, 'STOPPED_UNCLEAN');
      } catch (e) {
        dumpDirsDiagnostics('Test5B', dirsB);
        throw e;
      } finally {
        for (const a of serverB.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await serverB.stop().catch(() => {});
        cleanupSpawnedAndDir(spawnedB, dirsB.root);
      }
    });
  }

  // 6. Phase 2F F01: 3 consecutive Start/Stop cycles, Shutdown Watcher stop+restart, Legacy v1 upgrade & rollback, and fail-closed safety guards
  await test('F01: 3 consecutive Start/Stop rounds, Shutdown Watcher stop+restart, legacy v1 upgrade/rollback, and unsafe state/mutation guards', async () => {
    const boot1 = makeBoot(1, '2026-12-03T09:39:59.3555894Z', 0);
    const dirs = createIsolatedDirs('dsu-f01-');
    const port = 36100 + Math.floor(Math.random() * 800);
    const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'i31-f01-master-secret-32chars!!!' });
    const spawned: ChildProcess[] = [];

    try {
      await server.start();
      const dev = server.authManager.registerDevice('F01Dev', 'windows', ['local:read', 'local:read_file', 'local:write_file'], 'i31-f01-dev');
      const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
      const healthPath = path.join(dirs.controlDir, `${hash}.health.json`);
      const ownerPath = path.join(dirs.controlDir, `${hash}.daemon.lock`);
      const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);
      const workerLockPath = path.join(dirs.lockDir, `${hash}.lock`);
      fs.writeFileSync(path.join(dirs.configDir, 'projects.json'), JSON.stringify({
        projects: [{ projectId: 'p1', displayName: 'P1', root: dirs.workspaceDir, permissions: { read: true, write: true, test: false, build: false, hostExecution: false } }]
      }));
      fs.writeFileSync(path.join(dirs.workspaceDir, 'ping.txt'), 'f01-clean-cycle');
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\nLOCAL_PROJECTS_CONFIG=projects.json\n`);

      // A. 3 consecutive Start -> Task -> Clean IPC Stop cycles with ZERO manual cleanup!
      for (let round = 1; round <= 3; round++) {
        const daemon = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot1 });
        spawned.push(daemon);
        await waitFor(() => server.connectionManager.getConnectedAgents().some(a => a.deviceId === dev.deviceId) && fs.existsSync(controlPath), IS_WINDOWS ? 60000 : 15000);

        const t = server.taskStore.createTask({
          backend: 'local', capability: 'local:read_file', targetDeviceId: dev.deviceId, payload: { projectId: 'p1', relativePath: 'ping.txt' }
        });
        await waitFor(() => server.taskStore.getTask(t.taskId)?.status === 'succeeded', IS_WINDOWS ? 30000 : 10000);

        const stopOut = execFileSync(process.execPath, [
          path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'),
          'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'
        ], { env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true });
        const stopJson = JSON.parse(stopOut.trim());
        assert.strictEqual(stopJson.ok, true, `Round ${round} clean IPC shutdown must succeed`);
        assert.strictEqual(stopJson.clean, true);
        await waitFor(() => daemon.exitCode !== null, 15000);

        assert.strictEqual(fs.existsSync(ownerPath), false, `Round ${round}: daemon.lock removed`);
        assert.strictEqual(fs.existsSync(controlPath), false, `Round ${round}: control.json removed`);
        assert.strictEqual(fs.existsSync(workerLockPath), false, `Round ${round}: worker lock removed`);
        assert.strictEqual(fs.existsSync(healthPath), true, `Round ${round}: health.json preserved for diagnostics`);
        const health = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
        assert.strictEqual(health.version, 1);
        assert.strictEqual(health.phase, 'STOPPED');
        assert.strictEqual(health.reason, 'OPERATOR_STOP');
        assert.strictEqual(health.cleanShutdown?.schemaVersion, 2);
        assert.strictEqual(health.cleanShutdown?.verified, true);
        assert.strictEqual(health.cleanShutdown?.lockReleased, true);
        assert.ok(Buffer.byteLength(JSON.stringify(health), 'utf8') <= 4096, 'Rollback compatibility: health.json <= 4096 bytes');

        // Verify rollback compatibility on round 3: legacy ipc-control status + monitor-agent-health report EXPECTED_STOP
        if (round === 3) {
          const monitorOut = execFileSync(process.execPath, [
            path.join(VNEXT_ROOT, 'scripts', 'windows', 'monitor-agent-health.js')
          ], { env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true });
          const mon = JSON.parse(monitorOut.trim());
          assert.strictEqual(mon.phase, 'EXPECTED_STOP');
          assert.strictEqual(mon.reason, 'OPERATOR_STOP');
          // Legacy v1 daemon creates daemon.lock with O_EXCL ('wx') cleanly after v2 clean stop
          fs.writeFileSync(ownerPath, JSON.stringify({ daemonPid: 999999, deviceId: dev.deviceId, instanceId: crypto.randomBytes(16).toString('hex'), startedAt: Date.now() }), { flag: 'wx', mode: 0o600 });
          fs.unlinkSync(ownerPath);
        }
      }

      // B. Shutdown Watcher clean stop (including empty mailbox cleanup on Windows) -> immediate restart succeeds!
      const osSignalFile = path.join(dirs.root, 'trigger-os-shutdown.flag');
      const daemonSw = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot1, triggerOsShutdownSignalFile: osSignalFile });
      spawned.push(daemonSw);
      await waitFor(() => server.connectionManager.getConnectedAgents().some(a => a.deviceId === dev.deviceId) && fs.existsSync(controlPath), IS_WINDOWS ? 60000 : 15000);
      const swControl = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
      fs.writeFileSync(osSignalFile, '1');
      await waitFor(() => daemonSw.exitCode !== null, 20000);
      assert.strictEqual(fs.existsSync(ownerPath), false);
      assert.strictEqual(fs.existsSync(workerLockPath), false);
      if (IS_WINDOWS) {
        assert.strictEqual(fs.existsSync(swControl.ipcEndpoint), false, 'Shutdown watcher clean stop must remove empty mailbox');
      }
      const swHealth = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
      assert.strictEqual(swHealth.phase, 'STOPPED');
      assert.strictEqual(swHealth.reason, 'OS_GRACEFUL_SHUTDOWN');
      assert.strictEqual(swHealth.cleanShutdown?.trigger, 'OS_WM_ENDSESSION');

      // Even if an empty matching mailbox directory remained (e.g. client crashed right after deleting resp), restart succeeds cleanly!
      if (IS_WINDOWS) {
        assertPrivateDirectory(swControl.ipcEndpoint, true);
      }
      const daemonAfterSw = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot1 });
      spawned.push(daemonAfterSw);
      await waitFor(() => server.connectionManager.getConnectedAgents().some(a => a.deviceId === dev.deviceId), IS_WINDOWS ? 60000 : 15000);
      execFileSync(process.execPath, [
        path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'),
        'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'
      ], { env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true });
      await waitFor(() => daemonAfterSw.exitCode !== null, 15000);

      // C. Legacy v1 clean stop upgrade to v2 (no cleanShutdown field, optional empty matching mailbox) -> starts cleanly!
      const legacyInst = crypto.randomBytes(16).toString('hex');
      fs.writeFileSync(healthPath, JSON.stringify({
        version: 1, deviceId: dev.deviceId, instanceId: legacyInst, daemonPid: 999888,
        workerPid: null, phase: 'STOPPED', reason: 'OPERATOR_STOP', exitCode: null,
        recordedAt: new Date(Date.now() - 10_000).toISOString()
      }), { mode: 0o600 });
      const legacyMb = path.join(dirs.controlDir, `${hash}.${legacyInst}.ipc`);
      if (IS_WINDOWS) assertPrivateDirectory(legacyMb, true);
      const daemonUpgraded = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot1, deadPids: [999888] });
      spawned.push(daemonUpgraded);
      await waitFor(() => server.connectionManager.getConnectedAgents().some(a => a.deviceId === dev.deviceId), IS_WINDOWS ? 60000 : 15000);
      if (IS_WINDOWS) assert.strictEqual(fs.existsSync(legacyMb), false, 'Verified empty legacy mailbox cleaned on upgrade');
      execFileSync(process.execPath, [
        path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'),
        'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'
      ], { env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true });
      await waitFor(() => daemonUpgraded.exitCode !== null, 15000);

      // D. Unsafe health / mailbox states MUST STILL FAIL CLOSED!
      const selfProc = { pid: 77701, creationFileTime: '134408499990000001', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') };
      const unsafeCases: Array<{ name: string; setup: () => void; expectReason: RegExp }> = [
        {
          name: 'STOPPED_UNCLEAN',
          setup: () => {
            fs.writeFileSync(healthPath, JSON.stringify({
              version: 1, deviceId: dev.deviceId, instanceId: crypto.randomBytes(16).toString('hex'),
              daemonPid: 999881, workerPid: null, phase: 'STOPPED_UNCLEAN', reason: 'LOCK_RETAINED', exitCode: 13,
              recordedAt: new Date().toISOString()
            }), { mode: 0o600 });
          },
          expectReason: /PRIOR_STOP_UNCLEAN/
        },
        {
          name: 'WORKER_RUNNING_WITHOUT_OWNER',
          setup: () => {
            fs.writeFileSync(healthPath, JSON.stringify({
              version: 1, deviceId: dev.deviceId, instanceId: crypto.randomBytes(16).toString('hex'),
              daemonPid: 999882, workerPid: 999883, phase: 'WORKER_RUNNING', reason: 'LOCAL_LOCK_CONFIRMED', exitCode: null,
              recordedAt: new Date().toISOString()
            }), { mode: 0o600 });
          },
          expectReason: /UNRECONCILED_HEALTH_STATE_WITHOUT_OWNER/
        },
        {
          name: 'NON_EMPTY_MAILBOX_AFTER_CLEAN_STOP',
          setup: () => {
            const inst = crypto.randomBytes(16).toString('hex');
            fs.writeFileSync(healthPath, JSON.stringify({
              version: 1, deviceId: dev.deviceId, instanceId: inst,
              daemonPid: 999884, workerPid: null, phase: 'STOPPED', reason: 'OPERATOR_STOP', exitCode: 0,
              recordedAt: new Date().toISOString()
            }), { mode: 0o600 });
            const mb = path.join(dirs.controlDir, `${hash}.${inst}.ipc`);
            assertPrivateDirectory(mb, true);
            fs.writeFileSync(path.join(mb, 'req-1234567890abcdef1234567890abcdef.json'), '{"action":"STATUS"}', { mode: 0o600 });
          },
          expectReason: /NON_EMPTY_IPC_MAILBOX/
        }
      ];
      for (const uc of unsafeCases) {
        // Clean leftover mailboxes between subcases
        for (const f of fs.readdirSync(dirs.controlDir)) {
          if (f.endsWith('.ipc')) fs.rmSync(path.join(dirs.controlDir, f), { recursive: true, force: true });
        }
        uc.setup();
        const r = await acquireStartupOwnership({
          controlDir: dirs.controlDir, lockDir: dirs.lockDir, deviceId: dev.deviceId, deviceHash: hash,
          instanceId: crypto.randomBytes(16).toString('hex'), gatewayUrl: `ws://127.0.0.1:${port}/ws/agent`, agentToken: dev.token
        }, {
          bootProbe: () => boot1, checkPriorAnchorContinuity: () => ({ ok: true }),
          selfProcessProbe: () => selfProc, processProbe: () => ({ status: 'ABSENT' })
        });
        assert.strictEqual(r.ok, false, `Unsafe case ${uc.name} MUST fail closed`);
        assert.match(r.reason, uc.expectReason);
      }
      // Remove test non-empty mailbox before Step E
      for (const f of fs.readdirSync(dirs.controlDir)) {
        if (f.endsWith('.ipc')) fs.rmSync(path.join(dirs.controlDir, f), { recursive: true, force: true });
      }

      // E. Unreconciled uncertain mutation MUST NEVER be unblocked by a clean stop record!
      const mutTask = server.taskStore.createTask({
        backend: 'local', capability: 'local:write_file', targetDeviceId: dev.deviceId, payload: { projectId: 'p1', relativePath: 'm.txt', content: 'x' }
      });
      server.taskStore.claimTaskById(mutTask.taskId, dev.deviceId, 1, 'old-mut-sess');
      server.taskStore.startTask(mutTask.taskId, dev.deviceId, 'old-mut-sess');
      mutTask.lease!.leaseExpiresAt = Date.now() - 1000;
      server.taskStore.recoverStaleTasks();

      fs.writeFileSync(healthPath, JSON.stringify({
        version: 1, deviceId: dev.deviceId, instanceId: crypto.randomBytes(16).toString('hex'),
        daemonPid: 999889, workerPid: null, phase: 'STOPPED', reason: 'OPERATOR_STOP', exitCode: 0,
        recordedAt: new Date().toISOString()
      }), { mode: 0o600 });

      const daemonBlockedMut = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot1, deadPids: [999889] });
      spawned.push(daemonBlockedMut);
      await waitFor(() => daemonBlockedMut.exitCode !== null, IS_WINDOWS ? 60000 : 15000);
      assert.strictEqual(daemonBlockedMut.exitCode, 0);
      assert.strictEqual(server.connectionManager.getConnectedAgents().length, 0, 'Device with unresolved mutation MUST NOT stay registered');
      const finalHealth = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
      assert.strictEqual(finalHealth.phase, 'FAIL_CLOSED');
    } catch (e) {
      dumpDirsDiagnostics('Test6-F01', dirs);
      throw e;
    } finally {
      for (const a of server.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
      await server.stop().catch(() => {});
      cleanupSpawnedAndDir(spawned, dirs.root);
    }
  });

  // 7. Phase 2F F02: Real multiprocess simultaneous startup, dead recovery.lock takeover races (same-boot & cross-boot), and real SIGKILL crash recovery across stages
  await test('F02: Real multiprocess normal & dead-recovery-lock takeover races (same-boot & cross-boot) and hard SIGKILL death across stages', async () => {
    const boot1 = makeBoot(1, '2026-12-01T00:00:00.0000000Z', 0);
    const boot2 = makeBoot(2, '2026-12-03T09:39:59.3555894Z', 0);

    // A. Real multiprocess simultaneous normal startup (3 concurrent processes -> strictly 1 winner, 2 exit 0 fail-closed)
    {
      const dirs = createIsolatedDirs('dsu-f02n-');
      const port = 37000 + Math.floor(Math.random() * 500);
      const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'i31-f02n-master-secret-32chars!!' });
      const spawned: ChildProcess[] = [];
      try {
        await server.start();
        const dev = server.authManager.registerDevice('F02Norm', 'windows', ['local:read', 'local:read_file'], 'i31-f02-norm');
        fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

        const procs = [
          spawnDaemonWithProbeScript(dirs, { bootIdentity: boot2 }),
          spawnDaemonWithProbeScript(dirs, { bootIdentity: boot2 }),
          spawnDaemonWithProbeScript(dirs, { bootIdentity: boot2 })
        ];
        spawned.push(...procs);

        await waitFor(() => procs.filter(p => p.exitCode !== null).length === 2 && server.connectionManager.getConnectedAgents().length === 1, IS_WINDOWS ? 90000 : 15000);
        const losers = procs.filter(p => p.exitCode !== null);
        const winners = procs.filter(p => p.exitCode === null);
        assert.strictEqual(losers.length, 2);
        assert.strictEqual(winners.length, 1);
        for (const l of losers) assert.strictEqual(l.exitCode, 0);
        assert.strictEqual(server.connectionManager.getConnectedAgents().length, 1);

        execFileSync(process.execPath, [path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'), 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
          env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true
        });
        await waitFor(() => winners[0].exitCode !== null, 15000);
      } catch (e) {
        dumpDirsDiagnostics('Test7A-F02Norm', dirs);
        throw e;
      } finally {
        for (const a of server.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await server.stop().catch(() => {});
        cleanupSpawnedAndDir(spawned, dirs.root);
      }
    }

    // B. Real multiprocess takeover race on EXISTING dead recovery.lock (Same-Boot fail-closed vs Cross-Boot single winner)
    {
      // B1: Same-boot dead recovery.lock without journal -> ALL contenders fail closed, lock preserved for audit!
      const dirsSame = createIsolatedDirs('dsu-f02sb-');
      const spawnedSame: ChildProcess[] = [];
      try {
        const deviceId = 'i31-f02-sameboot';
        const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
        const deadLockPath = path.join(dirsSame.controlDir, `${hash}.recovery.lock`);
        const deadLockRaw = JSON.stringify({
          schemaVersion: 2, deviceId, instanceId: crypto.randomBytes(16).toString('hex'),
          bootIdentity: boot1,
          daemonProcess: { pid: 998877, creationFileTime: '134407574736110000', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('dead') },
          acquiredAt: new Date(Date.now() - 60_000).toISOString()
        });
        fs.writeFileSync(deadLockPath, deadLockRaw, { mode: 0o600 });
        fs.writeFileSync(path.join(dirsSame.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:1/ws/agent\nAGENT_ID=${deviceId}\nAGENT_TOKEN=dsu_device_placeholder.sig\n`);

        const p1 = spawnDaemonWithProbeScript(dirsSame, { bootIdentity: boot1, deadPids: [998877] });
        const p2 = spawnDaemonWithProbeScript(dirsSame, { bootIdentity: boot1, deadPids: [998877] });
        spawnedSame.push(p1, p2);
        await waitFor(() => p1.exitCode !== null && p2.exitCode !== null, IS_WINDOWS ? 60000 : 15000);
        assert.strictEqual(p1.exitCode, 0);
        assert.strictEqual(p2.exitCode, 0);
        assert.strictEqual(fs.readFileSync(deadLockPath, 'utf8'), deadLockRaw, 'Same-boot ambiguous dead recovery.lock MUST be preserved untouched');
      } finally {
        cleanupSpawnedAndDir(spawnedSame, dirsSame.root);
      }

      // B2: Cross-boot dead recovery.lock + dead residuals -> 3 concurrent contenders -> strictly 1 takes over & commits!
      const dirsCross = createIsolatedDirs('dsu-f02cb-');
      const portCross = 37600 + Math.floor(Math.random() * 400);
      const serverCross = new GatewayServer({ port: portCross, host: '127.0.0.1', storageDir: path.join(dirsCross.root, 'gw'), masterSecret: 'i31-f02cb-master-secret-32chars!' });
      const spawnedCross: ChildProcess[] = [];
      try {
        await serverCross.start();
        const dev = serverCross.authManager.registerDevice('F02Cross', 'windows', ['local:read', 'local:read_file'], 'i31-f02-cross');
        const resInfo = writeResidualV2State(dirsCross, dev.deviceId, boot1, { withIpcDir: true });
        fs.writeFileSync(path.join(dirsCross.controlDir, `${resInfo.hash}.recovery.lock`), JSON.stringify({
          schemaVersion: 2, deviceId: dev.deviceId, instanceId: crypto.randomBytes(16).toString('hex'),
          bootIdentity: boot1,
          daemonProcess: { pid: 998866, creationFileTime: '134407574736110000', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('dead-rec') },
          acquiredAt: new Date(Date.now() - 3600_000).toISOString()
        }), { mode: 0o600 });
        fs.writeFileSync(path.join(dirsCross.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${portCross}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

        const contenders = [
          spawnDaemonWithProbeScript(dirsCross, { bootIdentity: boot2, deadPids: [998866, 999991, 999992] }),
          spawnDaemonWithProbeScript(dirsCross, { bootIdentity: boot2, deadPids: [998866, 999991, 999992] }),
          spawnDaemonWithProbeScript(dirsCross, { bootIdentity: boot2, deadPids: [998866, 999991, 999992] })
        ];
        spawnedCross.push(...contenders);

        await waitFor(
          () => contenders.filter(p => p.exitCode !== null).length === 2 &&
            serverCross.connectionManager.getConnectedAgents().length === 1 &&
            !fs.existsSync(path.join(dirsCross.controlDir, `${resInfo.hash}.recovery-journal.json`)) &&
            !fs.existsSync(path.join(dirsCross.controlDir, `${resInfo.hash}.recovery.lock`)),
          IS_WINDOWS ? 90000 : 20000
        );
        const winner = contenders.find(p => p.exitCode === null)!;
        assert.ok(winner, 'Exactly one contender must win cross-boot dead recovery.lock takeover');
        assert.strictEqual(fs.existsSync(path.join(dirsCross.controlDir, `${resInfo.hash}.recovery.lock`)), false, 'Winner committed and released recovery.lock');
        assert.strictEqual(fs.existsSync(path.join(dirsCross.controlDir, `${resInfo.hash}.recovery-journal.json`)), false, 'Winner archived committed journal');

        execFileSync(process.execPath, [path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'), 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
          env: buildSubprocessEnv(dirsCross), encoding: 'utf8', timeout: 30000, windowsHide: true
        });
        await waitFor(() => winner.exitCode !== null, 15000);
      } catch (e) {
        dumpDirsDiagnostics('Test7B-F02Cross', dirsCross);
        throw e;
      } finally {
        for (const a of serverCross.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await serverCross.stop().catch(() => {});
        cleanupSpawnedAndDir(spawnedCross, dirsCross.root);
      }
    }

    // C. Real hard process death (SIGKILL) across Preflight, Archive, Worker Spawn, Before Commit, and After Commit!
    const killStages = ['AFTER_PREFLIGHT_VERIFIED', 'DURING_ARCHIVING_RESIDUALS', 'AFTER_SPAWNING_WORKER', 'BEFORE_COMMIT', 'AFTER_COMMIT'] as const;
    for (const stage of killStages) {
      const dirs = createIsolatedDirs(`dsu-f02k-`);
      const port = 38100 + Math.floor(Math.random() * 800);
      const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'i31-f02kill-master-secret-32c!!' });
      const spawned: ChildProcess[] = [];
      try {
        await server.start();
        const dev = server.authManager.registerDevice(`F02Kill-${stage}`, 'windows', ['local:read', 'local:read_file'], `i31-f02k-${stage.toLowerCase()}`);
        const resInfo = writeResidualV2State(dirs, dev.deviceId, boot1, { withIpcDir: true });
        fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);
        const markerFile = path.join(dirs.root, `killed-${stage}.txt`);
        const journalPath = path.join(dirs.controlDir, `${resInfo.hash}.recovery-journal.json`);
        const recLockPath = path.join(dirs.controlDir, `${resInfo.hash}.recovery.lock`);

        // 1. Spawn real daemon that hard-kills itself via SIGKILL at the target stage!
        const victim = spawnDaemonWithProbeScript(dirs, {
          bootIdentity: boot2,
          deadPids: [999991, 999992],
          hardKillAtStage: stage,
          hardKillMarkerFile: markerFile
        });
        spawned.push(victim);
        await waitFor(() => (victim.exitCode !== null || victim.signalCode !== null) && fs.existsSync(markerFile), IS_WINDOWS ? 60000 : 15000);
        // Clean up any orphaned worker process if victim was killed after spawning worker (simulating machine/process-tree death)
        const workerLockPath = path.join(dirs.lockDir, `${resInfo.hash}.lock`);
        if (fs.existsSync(workerLockPath)) {
          try {
            const wl = JSON.parse(fs.readFileSync(workerLockPath, 'utf8'));
            if (wl.pid && wl.pid !== 999992) {
              if (IS_WINDOWS) {
                try { execFileSync('taskkill.exe', ['/T', '/F', '/PID', String(wl.pid)], { stdio: 'ignore', windowsHide: true }); } catch {}
              } else {
                try { process.kill(wl.pid, 'SIGKILL'); } catch {}
              }
            }
          } catch {}
        }
        // Evict victim's WebSocket if it connected before BEFORE_COMMIT / AFTER_COMMIT kill
        for (const a of server.connectionManager.getConnectedAgents()) {
          if (a.deviceId === dev.deviceId) try { a.socket.terminate(); } catch {}
        }
        await new Promise(r => setTimeout(r, 300));

        if (stage === 'AFTER_COMMIT') {
          // Journal was already committed & archived, recovery.lock released, daemon.lock remains from boot2 -> same-boot restart MUST FAIL CLOSED!
          assert.strictEqual(fs.existsSync(journalPath), false, 'AFTER_COMMIT: active journal already archived');
          assert.strictEqual(fs.existsSync(recLockPath), false, 'AFTER_COMMIT: recovery.lock already released');
          assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${resInfo.hash}.daemon.lock`)), true, 'AFTER_COMMIT: daemon.lock remains for audit');
          const nextSameBoot = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot2 });
          spawned.push(nextSameBoot);
          await waitFor(() => nextSameBoot.exitCode !== null, IS_WINDOWS ? 60000 : 15000);
          assert.strictEqual(nextSameBoot.exitCode, 0);
          assert.strictEqual(server.connectionManager.getConnectedAgents().length, 0, 'Same-boot restart after committed kill must fail closed');
        } else {
          // Journal AND recovery.lock remain auditable on disk; OS kernel freed lifecycle guard automatically!
          assert.strictEqual(fs.existsSync(journalPath), true, `${stage}: auditable journal remains after SIGKILL`);
          assert.strictEqual(fs.existsSync(recLockPath), true, `${stage}: auditable recovery.lock remains after SIGKILL`);

          // Spawn 2 concurrent real successor daemons -> strictly 1 takes over & commits, other exits 0!
          const s1 = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot2, deadPids: [999991, 999992] });
          const s2 = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot2, deadPids: [999991, 999992] });
          spawned.push(s1, s2);
          await waitFor(
            () => (s1.exitCode !== null || s2.exitCode !== null) &&
              server.connectionManager.getConnectedAgents().length === 1 &&
              !fs.existsSync(journalPath) &&
              !fs.existsSync(recLockPath),
            IS_WINDOWS ? 90000 : 20000
          );
          const winner = s1.exitCode === null ? s1 : s2;
          const loser = s1.exitCode !== null ? s1 : s2;
          assert.strictEqual(loser.exitCode, 0);
          assert.strictEqual(winner.exitCode, null);
          assert.strictEqual(fs.existsSync(recLockPath), false);

          execFileSync(process.execPath, [path.join(VNEXT_ROOT, 'scripts', 'windows', 'ipc-control.js'), 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
            env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true
          });
          await waitFor(() => winner.exitCode !== null, 15000);
        }
      } catch (e) {
        dumpDirsDiagnostics(`Test7C-${stage}`, dirs);
        throw e;
      } finally {
        for (const a of server.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await server.stop().catch(() => {});
        cleanupSpawnedAndDir(spawned, dirs.root);
      }
    }
  });

  // 8. Phase 2F F04: Native helper absent vs corrupted fail-closed behavior & release provisioning manifest verification (Windows)
  if (IS_WINDOWS) {
    await test('F04: Native helper provisioning manifest verification, absent-helper safe fallback, and corrupted-helper fail-closed', async () => {
      const { acquireOsLifecycleGuard } = require(path.join(VNEXT_ROOT, 'scripts', 'windows', 'lifecycle-guard.js'));
      const dirs = createIsolatedDirs('dsu-f04-');
      try {
        const hash = crypto.createHash('sha256').update('f04-helper-test').digest('hex');

        // A. Absent helper -> safe .NET Local\ Named Mutex fallback STILL enforces mutual exclusion!
        const missingExe = path.join(dirs.root, 'missing-helper.exe');
        const g1 = await acquireOsLifecycleGuard({
          controlDir: dirs.controlDir, deviceHash: hash, watcherExePath: missingExe
        });
        assert.strictEqual(g1.ok, true, 'Absent helper must fall back cleanly to Windows built-in .NET Mutex');
        assert.strictEqual(g1.backend, 'windows-dotnet-mutex');
        const g2 = await acquireOsLifecycleGuard({
          controlDir: dirs.controlDir, deviceHash: hash, watcherExePath: missingExe
        });
        assert.strictEqual(g2.ok, false, 'Fallback .NET Mutex must reject concurrent contender');
        assert.strictEqual(g2.busy, true);
        await g1.releaseAsync();

        // B. Corrupted helper present on disk -> MUST FAIL CLOSED (NEVER silently bypass!)
        const corruptExe = path.join(dirs.root, 'corrupt-helper.exe');
        fs.writeFileSync(corruptExe, 'NOT_A_VALID_PE_BINARY_CORRUPTED_BYTES');
        const gCorrupt = await acquireOsLifecycleGuard({
          controlDir: dirs.controlDir, deviceHash: hash, watcherExePath: corruptExe
        });
        assert.strictEqual(gCorrupt.ok, false, 'Corrupted native helper MUST fail closed');
        assert.match(gCorrupt.reason, /LIFECYCLE_GUARD_HELPER_FAILED/);

        // C. Official release provisioning script builds, verifies manifest SHA-256 + live FILETIME, and detects tampering!
        const tempRelease = path.join(dirs.root, 'release-stage');
        fs.mkdirSync(tempRelease, { recursive: true });
        const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
        const provOut = execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', path.join(VNEXT_ROOT, 'scripts', 'windows', 'provision-native-helper.ps1'),
          '-ReleaseDir', tempRelease, '-Arch', archTag
        ], { encoding: 'utf8', windowsHide: true, timeout: 45000 });
        assert.ok(provOut.includes('[PROVISION_OK]'), 'Provisioning must verify native helper execution');
        const stagedExe = path.join(tempRelease, 'dist', 'windows', `shutdown-watcher-${archTag}.exe`);
        const stagedManifest = path.join(tempRelease, 'dist', 'windows', `shutdown-watcher-${archTag}.manifest.json`);
        assert.strictEqual(fs.existsSync(stagedExe), true);
        assert.strictEqual(fs.existsSync(stagedManifest), true);
        const manifest = JSON.parse(fs.readFileSync(stagedManifest, 'utf8'));
        assert.strictEqual(manifest.arch, archTag);
        assert.match(manifest.binarySha256, /^[a-f0-9]{64}$/);
        assert.match(manifest.sourceSha256, /^[a-f0-9]{64}$/);

        // Tamper 1 byte -> -VerifyOnly MUST reject!
        const raw = fs.readFileSync(stagedExe);
        raw[raw.length - 1] ^= 0xff;
        fs.writeFileSync(stagedExe, raw);
        assert.throws(() => execFileSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', path.join(VNEXT_ROOT, 'scripts', 'windows', 'build-shutdown-watcher.ps1'),
          '-Arch', archTag, '-OutDir', path.join(tempRelease, 'dist', 'windows'), '-VerifyOnly'
        ], { encoding: 'utf8', windowsHide: true, timeout: 30000 }), 'Tampered binary must fail SHA-256 verification');
      } finally {
        cleanupSpawnedAndDir([], dirs.root);
      }
    });
  }

  // 10. F01 Deterministic concurrency & fail-closed owner/ACL/persistent-write guards
  await test('F01: Concurrent control/owner read succeeds while owner mismatch and persistent write errors fail closed', async () => {
    const boot1 = makeBoot(1, '2026-12-03T09:39:59.3555894Z', 0);

    // 10A. Legitimate concurrent read-only access (control.json + daemon.lock) during daemon startup & OS_SHUTDOWN
    {
      const dirs = createIsolatedDirs('dsu-f01conc-');
      const port = 38200 + Math.floor(Math.random() * 500);
      const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'i31-f01conc-master-secret-32c!' });
      const spawned: ChildProcess[] = [];
      let readerProc: ChildProcess | null = null;
      try {
        await server.start();
        const dev = server.authManager.registerDevice('F01Conc', 'windows', ['local:read'], 'i31-f01-conc');
        const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
        const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);
        const ownerPath = path.join(dirs.controlDir, `${hash}.daemon.lock`);
        const healthPath = path.join(dirs.controlDir, `${hash}.health.json`);
        const stopReaderFlag = path.join(dirs.root, 'stop-reader.flag');
        const readerStatsFile = path.join(dirs.root, 'reader-stats.json');
        fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

        const readerScript = `
          const fs = require('fs');
          const [ctrlPath, ownPath, stopFlag, statsPath] = process.argv.slice(1);
          let ctrlReads = 0, ownReads = 0, syntaxErrors = 0;
          const fsErrors = {};
          while (!fs.existsSync(stopFlag)) {
            if (fs.existsSync(ctrlPath)) {
              try { JSON.parse(fs.readFileSync(ctrlPath, 'utf8')); ctrlReads++; } catch (e) {
                if (e instanceof SyntaxError) syntaxErrors++;
                else if (e && e.code !== 'ENOENT') {
                  const k = (e.code || 'ERR') + ':' + (e.syscall || '');
                  fsErrors[k] = (fsErrors[k] || 0) + 1;
                }
              }
            }
            if (fs.existsSync(ownPath)) {
              try { JSON.parse(fs.readFileSync(ownPath, 'utf8')); ownReads++; } catch (e) {
                if (e instanceof SyntaxError) syntaxErrors++;
                else if (e && e.code !== 'ENOENT') {
                  const k = (e.code || 'ERR') + ':' + (e.syscall || '');
                  fsErrors[k] = (fsErrors[k] || 0) + 1;
                }
              }
            }
          }
          fs.writeFileSync(statsPath, JSON.stringify({ ctrlReads, ownReads, syntaxErrors, fsErrors }));
        `;
        readerProc = spawn(process.execPath, ['-e', readerScript, controlPath, ownerPath, stopReaderFlag, readerStatsFile], { stdio: 'ignore', windowsHide: true });

        const osSignalFile = path.join(dirs.root, 'trigger-os-shutdown.flag');
        const daemon = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot1, triggerOsShutdownSignalFile: osSignalFile });
        spawned.push(daemon);
        await waitFor(() => server.connectionManager.getConnectedAgents().some(a => a.deviceId === dev.deviceId) && fs.existsSync(controlPath), IS_WINDOWS ? 60000 : 15000);
        const swControl = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
        await waitFor(() => {
          if (!fs.existsSync(healthPath)) return false;
          const h = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
          return h.phase === 'WORKER_RUNNING';
        }, 15000);
        fs.writeFileSync(osSignalFile, '1');
        await waitFor(() => daemon.exitCode !== null, 20000);
        fs.writeFileSync(stopReaderFlag, '1');
        await waitFor(() => fs.existsSync(readerStatsFile), 5000);

        const stats = JSON.parse(fs.readFileSync(readerStatsFile, 'utf8'));
        assert.ok(stats.ctrlReads > 10, `Expected concurrent control.json reads, got ${stats.ctrlReads}`);
        assert.ok(stats.ownReads > 10, `Expected concurrent daemon.lock reads, got ${stats.ownReads}`);
        assert.strictEqual(stats.syntaxErrors, 0, 'Atomic publish must never expose partial JSON to concurrent readers');

        const health = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
        assert.strictEqual(health.phase, 'STOPPED');
        assert.strictEqual(health.reason, 'OS_GRACEFUL_SHUTDOWN');
        if (IS_WINDOWS) {
          assert.strictEqual(fs.existsSync(swControl.ipcEndpoint), false, 'Empty mailbox removed on clean OS shutdown');
        }
      } finally {
        if (readerProc && readerProc.exitCode === null) { try { readerProc.kill('SIGKILL'); } catch {} }
        for (const a of server.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await server.stop().catch(() => {});
        cleanupSpawnedAndDir(spawned, dirs.root);
      }
    }

    // 10B. Real Owner Mismatch before worker control publish MUST fail closed & NOT overwrite other owner's lock
    {
      const dirs = createIsolatedDirs('dsu-f01own-');
      const port = 38700 + Math.floor(Math.random() * 500);
      const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'i31-f01own-master-secret-32c!' });
      const spawned: ChildProcess[] = [];
      try {
        await server.start();
        const dev = server.authManager.registerDevice('F01OwnerMismatch', 'windows', ['local:read'], 'i31-f01-own');
        const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
        const ownerPath = path.join(dirs.controlDir, `${hash}.daemon.lock`);
        const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);
        const healthPath = path.join(dirs.controlDir, `${hash}.health.json`);
        fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

        const slowPreload = path.join(dirs.root, 'slow-worker-preload.js');
        fs.writeFileSync(slowPreload, 'const deadline = Date.now() + 800; while (Date.now() < deadline) {}');

        const daemon = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot1, fixtureSlowWritePreload: slowPreload, triggerOsShutdownSignalFile: path.join(dirs.root, 'unused-os-shutdown.flag') });
        spawned.push(daemon);
        await waitFor(() => {
          if (!fs.existsSync(ownerPath) || !fs.existsSync(controlPath)) return false;
          const logFile = path.join(dirs.logDir, 'agent-daemon.log');
          return fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('Agent worker started with PID:');
        }, 20000);
        const otherOwner = JSON.stringify({
          schemaVersion: 2,
          deviceId: dev.deviceId,
          instanceId: 'ffffffffffffffffffffffffffffffff',
          daemonPid: 888888,
          startedAt: Date.now()
        });
        fs.writeFileSync(ownerPath, otherOwner, { mode: 0o600 });

        await waitFor(() => daemon.exitCode !== null, 30000);
        assert.strictEqual(daemon.exitCode, 0);
        assert.strictEqual(fs.readFileSync(ownerPath, 'utf8'), otherOwner, 'Must NOT overwrite another instance owner record');
        const logText = fs.readFileSync(path.join(dirs.logDir, 'agent-daemon.log'), 'utf8');
        assert.match(logText, /\[DAEMON\]\[FAIL_CLOSED\].*(IPC_CONTROL_PUBLISH_FAILURE|DAEMON_OWNERSHIP_LOST|Recovery state could not be verified)/);
        assert.ok(fs.existsSync(healthPath));
      } finally {
        for (const a of server.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await server.stop().catch(() => {});
        cleanupSpawnedAndDir(spawned, dirs.root);
      }
    }

    // 10C. Persistent Windows read-only/ACL write failure on controlPath MUST exhaust bounded retry and fail closed
    if (IS_WINDOWS) {
      const dirs = createIsolatedDirs('dsu-f01acl-');
      const port = 39200 + Math.floor(Math.random() * 500);
      const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'i31-f01acl-master-secret-32c!' });
      const spawned: ChildProcess[] = [];
      let controlPathForCleanup = '';
      try {
        await server.start();
        const dev = server.authManager.registerDevice('F01PersistFail', 'windows', ['local:read'], 'i31-f01-acl');
        const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
        const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);
        controlPathForCleanup = controlPath;
        const healthPath = path.join(dirs.controlDir, `${hash}.health.json`);
        fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

        const slowPreload = path.join(dirs.root, 'slow-worker-preload.js');
        fs.writeFileSync(slowPreload, 'const deadline = Date.now() + 800; while (Date.now() < deadline) {}');

        const daemon = spawnDaemonWithProbeScript(dirs, { bootIdentity: boot1, fixtureSlowWritePreload: slowPreload, triggerOsShutdownSignalFile: path.join(dirs.root, 'unused-os-shutdown.flag') });
        spawned.push(daemon);
        await waitFor(() => fs.existsSync(controlPath), 20000);
        execFileSync('attrib', ['+R', controlPath], { windowsHide: true });

        await waitFor(() => daemon.exitCode !== null, 30000);
        assert.strictEqual(daemon.exitCode, 0);
        const health = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
        assert.strictEqual(health.phase, 'FAIL_CLOSED');
        assert.strictEqual(health.reason, 'IPC_CONTROL_PUBLISH_FAILURE');
        const logText = fs.readFileSync(path.join(dirs.logDir, 'agent-daemon.log'), 'utf8');
        assert.match(logText, /\[DAEMON\]\[CONTROL_PUBLISH_ERROR\] code=EPERM errno=-4048 syscall=rename/);
        assert.strictEqual(fs.readdirSync(dirs.controlDir).filter(f => f.endsWith('.tmp')).length, 0, 'No leftover .tmp files');
      } finally {
        if (controlPathForCleanup && fs.existsSync(controlPathForCleanup)) {
          try { execFileSync('attrib', ['-R', controlPathForCleanup], { windowsHide: true }); } catch {}
        }
        for (const a of server.connectionManager.getConnectedAgents()) try { a.socket.terminate(); } catch {}
        await server.stop().catch(() => {});
        cleanupSpawnedAndDir(spawned, dirs.root);
      }
    }
  });

  return { passed, failed };
}

if (require.main === module) {
  runIssue31LocalRecoveryAndShutdownTests().then(res => {
    console.log('Issue #31 Local Recovery & Shutdown Tests:', JSON.stringify(res));
    process.exit(res.failed > 0 ? 1 : 0);
  });
}
