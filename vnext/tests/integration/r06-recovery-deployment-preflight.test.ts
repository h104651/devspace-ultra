import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn, ChildProcess } from 'child_process';
import { GatewayServer } from '../../src/gateway/server';

const VNEXT_ROOT = path.resolve(__dirname, '../..');
const WIN_SCRIPTS = path.join(VNEXT_ROOT, 'scripts', 'windows');
const DAEMON_SCRIPT = path.join(WIN_SCRIPTS, 'agent-daemon.js');
const IPC_CONTROL_SCRIPT = path.join(WIN_SCRIPTS, 'ipc-control.js');
const MONITOR_SCRIPT = path.join(WIN_SCRIPTS, 'monitor-agent-health.js');
const PREFLIGHT_SCRIPT = path.join(WIN_SCRIPTS, 'preflight-service-dirs.js');
const MIGRATE_ACL_PS1 = path.join(WIN_SCRIPTS, 'migrate-private-dir-acl.ps1');
const REGISTER_AGENT_PS1 = path.join(WIN_SCRIPTS, 'register-agent-task.ps1');
const REGISTER_MON_PS1 = path.join(WIN_SCRIPTS, 'register-health-monitor-task.ps1');
const VERIFY_MON_PS1 = path.join(WIN_SCRIPTS, 'verify-health-monitor.ps1');
const IPC_ACL_PS1 = path.join(WIN_SCRIPTS, 'ipc-private-acl.ps1');
const IS_WINDOWS = process.platform === 'win32';

const { assertPrivateDirectory } = require(path.join(WIN_SCRIPTS, 'ipc-security.js'));
const {
  resolveBackupRoot,
  assertSafeLockDirectory,
  acquireStartupOwnership
} = require(path.join(WIN_SCRIPTS, 'recovery-transaction.js'));
const {
  computeBootEpochFingerprint,
  hashCommandLine,
  probeWindowsBootIdentity,
  probeSelfProcessIdentity
} = require(path.join(WIN_SCRIPTS, 'windows-boot-identity.js'));
const { preflightServiceDirectories } = require(PREFLIGHT_SCRIPT);

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeBoot(num: number, startUtc: string) {
  const b: any = {
    schemaVersion: 1,
    platform: 'win32',
    arch: process.arch,
    kernelBootRecordId: 400000 + num * 100,
    kernelStartTimeUtc: startUtc,
    kernelBootMode: 0,
    kernelBootTypeRecordId: 400008 + num * 100,
    kernelBootType: 0,
    eventLogStartRecordId: 399990 + num * 100,
    prefetchBootId: 70 + num
  };
  b.bootEpochFingerprint = computeBootEpochFingerprint(b);
  return b;
}

function makePriorBoot(curBoot: any, startUtc = '2026-12-01T00:00:00.0000000Z') {
  const b: any = {
    schemaVersion: 1,
    platform: 'win32',
    arch: curBoot.arch || process.arch,
    kernelBootRecordId: Math.max(10, Number(curBoot.kernelBootRecordId) - 1000),
    kernelStartTimeUtc: startUtc,
    kernelBootMode: 0,
    kernelBootTypeRecordId: Math.max(2, Number(curBoot.kernelBootTypeRecordId) - 1000),
    kernelBootType: 0,
    eventLogStartRecordId: Math.max(1, Number(curBoot.eventLogStartRecordId) - 1000),
    prefetchBootId: curBoot.prefetchBootId !== null && curBoot.prefetchBootId !== undefined
      ? Math.max(0, Number(curBoot.prefetchBootId) - 1)
      : null
  };
  b.bootEpochFingerprint = computeBootEpochFingerprint(b);
  return b;
}

function createIsolatedDirs(prefix: string, options: { createBackupDir?: boolean; createProtectedBackupDir?: boolean } = {}) {
  const root = IS_WINDOWS
    ? path.join(os.homedir(), prefix + crypto.randomBytes(10).toString('hex'))
    : fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (IS_WINDOWS) assertPrivateDirectory(root, true);
  const configDir = path.join(root, 'config');
  const logDir = path.join(root, 'logs');
  const homeDir = path.join(root, 'home');
  const localAppDataDir = path.join(homeDir, 'AppData', 'Local');
  const lockDir = path.join(homeDir, '.devspace-ultra', 'agent-locks');
  const controlDir = path.join(homeDir, '.devspace-ultra', 'agent-control');
  // Match the platform's default backup-root layout without relying on the resolver under test.
  const backupDir = IS_WINDOWS
    ? path.join(localAppDataDir, 'devspace-ultra-backups')
    : path.join(path.dirname(controlDir), 'devspace-ultra-backups');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(localAppDataDir, { recursive: true });
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspaceDir, { recursive: true });
  assertPrivateDirectory(controlDir, true);
  if (options.createProtectedBackupDir) {
    assertPrivateDirectory(backupDir, true);
  } else if (options.createBackupDir) {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o755 });
    // On POSIX the negative fixture must remain non-private even under umask 077.
    if (!IS_WINDOWS) fs.chmodSync(backupDir, 0o755);
  }
  return { root, configDir, logDir, homeDir, localAppDataDir, lockDir, controlDir, backupDir, workspaceDir };
}

function buildSubprocessEnv(dirs: ReturnType<typeof createIsolatedDirs>, extra: Record<string, string> = {}) {
  const overrides: Record<string, string> = {
    USERPROFILE: dirs.homeDir,
    HOME: dirs.homeDir,
    LOCALAPPDATA: dirs.localAppDataDir,
    DEVSPACE_RELEASE_DIR: VNEXT_ROOT,
    DEVSPACE_CONFIG_DIR: dirs.configDir,
    DEVSPACE_LOG_DIR: dirs.logDir,
    DEVSPACE_AGENT_LOCK_DIR: dirs.lockDir,
    DEVSPACE_AGENT_CONTROL_DIR: dirs.controlDir,
    ...extra
  };
  const keys = new Set(Object.keys(overrides).map(k => k.toUpperCase()));
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !keys.has(k.toUpperCase()) && !/^(DEVSPACE_|AGENT_|GATEWAY_URL$)/i.test(k))
  );
  return { ...inherited, ...overrides };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15000, intervalMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function cleanupDirsAndSpawned(spawned: ChildProcess[], rootDir: string) {
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
  try {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch {}
}

function runPs51(script: string, args: string[] = []): { status: number; stdout: string; stderr: string } {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const ps51 = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
  env.PSModulePath = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  try {
    const stdout = execFileSync(ps51, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
      env, encoding: 'utf8', windowsHide: true, timeout: 60000
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err: any) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || err.message || '')
    };
  }
}

function runPs51Command(command: string, envOverrides?: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const ps51 = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const baseEnv = envOverrides || process.env;
  const env = Object.fromEntries(Object.entries(baseEnv).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
  env.PSModulePath = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  try {
    const stdout = execFileSync(ps51, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      env, encoding: 'utf8', windowsHide: true, timeout: 60000
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err: any) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || err.message || '')
    };
  }
}

function invokeIpcStatus(dirs: ReturnType<typeof createIsolatedDirs>, deviceId: string): { status: number; data: any } {
  try {
    const out = execFileSync(process.execPath, [IPC_CONTROL_SCRIPT, 'status', '--device-id', deviceId, '--json'], {
      env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true
    });
    return { status: 0, data: JSON.parse(out.trim()) };
  } catch (err: any) {
    return { status: typeof err.status === 'number' ? err.status : 1, data: JSON.parse(String(err.stdout || '{}').trim()) };
  }
}

function invokeMonitor(dirs: ReturnType<typeof createIsolatedDirs>): { status: number; report: any } {
  try {
    const out = execFileSync(process.execPath, [MONITOR_SCRIPT], {
      env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 45000, windowsHide: true
    });
    return { status: 0, report: JSON.parse(out.trim()) };
  } catch (err: any) {
    const txt = String(err.stdout || '').trim();
    return { status: typeof err.status === 'number' ? err.status : 2, report: txt ? JSON.parse(txt) : null };
  }
}

function writeResidualV2State(dirs: ReturnType<typeof createIsolatedDirs>, deviceId: string, bootIdentity: any, daemonPid = 999991, workerPid = 999992) {
  const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
  const instanceId = crypto.randomBytes(16).toString('hex');
  const daemonFt = '134407574736110000';
  const workerFt = '134407574762200000';
  const workerNonce = crypto.randomUUID();
  const startedAt = Date.now() - 3600_000;

  const daemonLock = {
    schemaVersion: 2,
    deviceId,
    instanceId,
    daemonPid,
    startedAt,
    bootIdentity,
    daemonProcess: {
      pid: daemonPid,
      creationFileTime: daemonFt,
      parentPid: 1,
      executablePath: process.execPath,
      commandLineHash: hashCommandLine('agent-daemon.js')
    },
    workerProcess: { pid: workerPid, creationFileTime: workerFt, nonce: workerNonce },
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
    startedAt
  };
  fs.writeFileSync(path.join(dirs.controlDir, `${hash}.control.json`), JSON.stringify(control), { mode: 0o600 });

  const health = {
    version: 1,
    deviceId,
    instanceId,
    daemonPid,
    workerPid,
    phase: 'WORKER_RUNNING',
    reason: 'LOCAL_LOCK_CONFIRMED',
    exitCode: null,
    recordedAt: new Date(startedAt + 1000).toISOString()
  };
  fs.writeFileSync(path.join(dirs.controlDir, `${hash}.health.json`), JSON.stringify(health), { mode: 0o600 });

  const workerLock = {
    schemaVersion: 2,
    pid: workerPid,
    deviceId,
    startedAt,
    nonce: workerNonce,
    creationFileTime: workerFt,
    bootEpochFingerprint: bootIdentity.bootEpochFingerprint,
    daemonInstanceId: instanceId
  };
  fs.writeFileSync(path.join(dirs.lockDir, `${hash}.lock`), JSON.stringify(workerLock), { mode: 0o600 });
  return { hash, instanceId, startedAt, control, daemonLock, health };
}

export async function runR06RecoveryDeploymentPreflightTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      console.error(`[R06 TEST FAIL] ${name}:`, err);
    }
  }

  // 1. Shared resolveBackupRoot + missing Backup Root created with Protected DACL on preflight & normal startup
  await test('R06-01: Shared resolveBackupRoot and missing Backup Root initialized with Protected DACL', async () => {
    const dirs = createIsolatedDirs('dsu-r06-01-');
    const port = 39100 + Math.floor(Math.random() * 500);
    const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'r06-01-master-secret-32-chars-min!' });
    const spawned: ChildProcess[] = [];
    try {
      const resolvedDefault = resolveBackupRoot(dirs.controlDir, { LOCALAPPDATA: dirs.localAppDataDir });
      assert.strictEqual(
        path.resolve(resolvedDefault),
        path.resolve(IS_WINDOWS ? path.join(dirs.localAppDataDir, 'devspace-ultra-backups') : path.join(path.dirname(dirs.controlDir), 'devspace-ultra-backups'))
      );

      await server.start();
      const dev = server.authManager.registerDevice('R06-01', 'windows', ['local:read'], 'r06-dev-01');
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

      // Read-only preflight reports MISSING_SAFE_TO_CREATE without creating directory
      const ro = preflightServiceDirectories({
        cfg: { releaseDir: VNEXT_ROOT, configDir: dirs.configDir, envPath: path.join(dirs.configDir, '.env'), logDir: dirs.logDir },
        processEnv: buildSubprocessEnv(dirs),
        createMissing: false
      });
      assert.strictEqual(ro.ok, true);
      assert.strictEqual(path.resolve(ro.backupRoot), path.resolve(dirs.backupDir));
      assert.strictEqual(ro.checks.backupRoot.status, 'MISSING_SAFE_TO_CREATE');
      assert.strictEqual(fs.existsSync(dirs.backupDir), false);

      // Preflight with --create-missing initializes Backup Root with protected DACL
      const cm = preflightServiceDirectories({
        cfg: { releaseDir: VNEXT_ROOT, configDir: dirs.configDir, envPath: path.join(dirs.configDir, '.env'), logDir: dirs.logDir },
        processEnv: buildSubprocessEnv(dirs),
        createMissing: true
      });
      assert.strictEqual(cm.ok, true);
      assert.strictEqual(path.resolve(cm.backupRoot), path.resolve(dirs.backupDir));
      assert.strictEqual(cm.checks.backupRoot.status, 'CREATED_PROTECTED');
      assertPrivateDirectory(dirs.backupDir, false);

      // Remove backupRoot and verify normal daemon startup initializes it with protected DACL
      fs.rmSync(dirs.backupDir, { recursive: true, force: true });
      const daemon = spawn(process.execPath, [DAEMON_SCRIPT], { env: buildSubprocessEnv(dirs), stdio: 'ignore', windowsHide: true });
      spawned.push(daemon);
      await waitFor(() => server.connectionManager.getConnectedAgents().length === 1 && fs.existsSync(dirs.backupDir), IS_WINDOWS ? 60000 : 15000);
      assertPrivateDirectory(dirs.backupDir, false);

      execFileSync(process.execPath, [IPC_CONTROL_SCRIPT, 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
        env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true
      });
      await waitFor(() => daemon.exitCode !== null, 15000);
    } finally {
      await server.stop().catch(() => {});
      cleanupDirsAndSpawned(spawned, dirs.root);
    }
  });

  // 2 & 3 & 7 & 9. Inherited Backup Root fails closed in preflight/Case1/Case3; explicit migration preserves files & lockDir contract
  await test('R06-02/03/07/09: Inherited Backup Root fails closed, lockDir contract preserved, explicit migration preserves SHA-256 & Case 3 commits', async () => {
    const dirs = createIsolatedDirs('dsu-r06-03-', { createBackupDir: true });
    const port = 39600 + Math.floor(Math.random() * 500);
    const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'r06-03-master-secret-32-chars-min!' });
    const spawned: ChildProcess[] = [];
    try {
      await server.start();
      const dev = server.authManager.registerDevice('R06-03', 'windows', ['local:read'], 'r06-dev-03');
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

      // Place pre-existing backup data inside backupRoot
      const preSub = path.join(dirs.backupDir, 'pre-139c5b9-20261207');
      fs.mkdirSync(preSub, { recursive: true });
      const dataFile = path.join(preSub, 'snapshot.json');
      fs.writeFileSync(dataFile, JSON.stringify({ preserved: true, epoch: 1 }));
      const expectedSha = sha256File(dataFile);

      // Verify lockDir (created with inherited ACL via mkdirSync) remains valid per lockDir compatibility contract
      assertSafeLockDirectory(dirs.lockDir);

      // Preflight MUST fail closed with IPC_ACL_INVALID_BACKUP_DIR
      const pf = preflightServiceDirectories({
        cfg: { releaseDir: VNEXT_ROOT, configDir: dirs.configDir, envPath: path.join(dirs.configDir, '.env'), logDir: dirs.logDir },
        processEnv: buildSubprocessEnv(dirs),
        createMissing: true
      });
      assert.strictEqual(path.resolve(pf.backupRoot), path.resolve(dirs.backupDir));
      assert.strictEqual(pf.ok, false);
      assert.strictEqual(pf.errorCode, 'IPC_ACL_INVALID_BACKUP_DIR');

      // Case 1 normal startup MUST fail closed with IPC_ACL_INVALID_BACKUP_DIR
      // makePriorBoot defaults to December 1; a synthetic current boot must differ.
      const boot1 = IS_WINDOWS ? probeWindowsBootIdentity() : makeBoot(1, '2026-12-14T00:00:00.0000000Z');
      const selfProc = IS_WINDOWS
        ? probeSelfProcessIdentity()
        : { pid: process.pid, creationFileTime: '134408499990000001', parentPid: process.ppid, executablePath: process.execPath, commandLineHash: hashCommandLine('test') };
      const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');

      const case1Fail = await acquireStartupOwnership({
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        backupRoot: dirs.backupDir,
        deviceId: dev.deviceId,
        deviceHash: hash,
        instanceId: crypto.randomBytes(16).toString('hex'),
        gatewayUrl: `http://127.0.0.1:${port}/ws/agent`,
        agentToken: dev.token
      }, {
        bootProbe: () => boot1,
        checkPriorAnchorContinuity: () => ({ ok: true }),
        selfProcessProbe: () => selfProc,
        processProbe: () => ({ status: 'ABSENT' })
      });
      assert.strictEqual(case1Fail.ok, false);
      assert.strictEqual(case1Fail.reason, 'IPC_ACL_INVALID_BACKUP_DIR');

      // Case 3 cross-boot recovery MUST fail closed with IPC_ACL_INVALID_BACKUP_DIR without touching residuals
      const prevBoot = makePriorBoot(boot1);
      writeResidualV2State(dirs, dev.deviceId, prevBoot);
      const gatewayUrlCalled = { count: 0 };
      const case3RealFail = await acquireStartupOwnership({
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        backupRoot: dirs.backupDir,
        deviceId: dev.deviceId,
        deviceHash: hash,
        instanceId: crypto.randomBytes(16).toString('hex'),
        gatewayUrl: `http://127.0.0.1:${port}/ws/agent`,
        agentToken: dev.token
      }, {
        bootProbe: () => boot1,
        checkPriorAnchorContinuity: () => ({ ok: true }),
        selfProcessProbe: () => selfProc,
        processProbe: () => ({ status: 'ABSENT' }),
        httpPostJson: async () => { gatewayUrlCalled.count++; throw new Error('Should not reach Gateway'); }
      });
      assert.strictEqual(case3RealFail.ok, false);
      assert.strictEqual(case3RealFail.reason, 'IPC_ACL_INVALID_BACKUP_DIR');
      assert.strictEqual(gatewayUrlCalled.count, 0, 'Must fail closed before Gateway preflight');
      assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${hash}.daemon.lock`)), true, 'Residuals must remain untouched');

      // Verify B03/F02: Real Case 3 ACL failure happens before Journal creation and releases recovery.lock.
      // recovery-diagnostic.json on disk + ipc-control preserve exact forensic reason, while monitor-agent-health
      // has no trusted Attempt Anchor and safely degrades to generic PENDING (IPC_OWNER_NOT_LIVE) without trusting
      // an unanchored diagnostic solely via previousInstanceId.
      assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${hash}.recovery-journal.json`)), false);
      assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${hash}.recovery.lock`)), false);
      const st = invokeIpcStatus(dirs, dev.deviceId);
      assert.strictEqual(st.data.ok, false);
      assert.ok(String(st.data.error).startsWith('IPC_OWNER_NOT_LIVE:'));
      assert.strictEqual(st.data.recoveryContext, undefined);
      assert.strictEqual(st.data.recoveryDiagnostic?.state, 'FAIL_CLOSED');
      assert.strictEqual(st.data.recoveryDiagnostic?.reason, 'IPC_ACL_INVALID_BACKUP_DIR');
      const mon = invokeMonitor(dirs);
      assert.strictEqual(mon.status, 0);
      assert.strictEqual(mon.report.phase, 'PENDING');
      assert.strictEqual(mon.report.reason, 'IPC_OWNER_NOT_LIVE');

      if (IS_WINDOWS) {
        // Unconfirmed migration must refuse
        const unconfirmed = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir]);
        assert.notStrictEqual(unconfirmed.status, 0);

        // Explicit migration succeeds, records before/after JSON, and preserves child SHA-256
        const auditPath = path.join(dirs.root, 'migration-audit.json');
        const mig = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', auditPath]);
        assert.strictEqual(mig.status, 0, mig.stderr);
        const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
        assert.strictEqual(audit.ok, true);
        assert.strictEqual(audit.migrated, true);
        assert.strictEqual(audit.recursiveMutation, false);
        assert.strictEqual(audit.validatorExitCode, 0);
        assert.strictEqual(audit.before.areAccessRulesProtected, false);
        assert.strictEqual(audit.after.areAccessRulesProtected, true);
        assert.strictEqual(sha256File(dataFile), expectedSha, 'Pre-existing backup file SHA-256 must be preserved');
      } else {
        fs.chmodSync(dirs.backupDir, 0o700);
      }

      // After migration, preflight passes and Case 3 recovery commits end-to-end!
      const pfAfter = preflightServiceDirectories({
        cfg: { releaseDir: VNEXT_ROOT, configDir: dirs.configDir, envPath: path.join(dirs.configDir, '.env'), logDir: dirs.logDir },
        processEnv: buildSubprocessEnv(dirs),
        createMissing: false
      });
      assert.strictEqual(pfAfter.ok, true);

      // Launch real daemon (with mocked prior boot anchor via preload on non-Windows or real Windows bootProbe since prevBoot < boot1)
      const runner = path.join(dirs.root, 'run-case3.js');
      fs.writeFileSync(runner, `
        const { runDaemon } = require(${JSON.stringify(DAEMON_SCRIPT)});
        const { probeSelfProcessIdentity, hashCommandLine } = require(${JSON.stringify(path.join(WIN_SCRIPTS, 'windows-boot-identity.js'))});
        const selfProc = process.platform === 'win32'
          ? probeSelfProcessIdentity()
          : { pid: process.pid, creationFileTime: '13440849999' + String(process.pid).padStart(7, '0').slice(0, 7), parentPid: process.ppid, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') };
        runDaemon({
          bootProbe: () => (${JSON.stringify(boot1)}),
          checkPriorAnchorContinuity: () => ({ ok: true }),
          selfProcessProbe: () => selfProc,
          processProbe: (pid) => pid === process.pid ? { status: 'FOUND', ...selfProc } : { status: 'ABSENT' }
        });
      `);
      const daemon = spawn(process.execPath, [runner], { env: buildSubprocessEnv(dirs), stdio: 'ignore', windowsHide: true });
      spawned.push(daemon);
      await waitFor(
        () => server.connectionManager.getConnectedAgents().length === 1 && !fs.existsSync(path.join(dirs.controlDir, `${hash}.recovery-journal.json`)),
        IS_WINDOWS ? 60000 : 15000
      );
      assert.strictEqual(sha256File(dataFile), expectedSha, 'Pre-existing backup file SHA-256 unchanged after Case 3 recovery');

      // Healthy monitor check while old FAIL_CLOSED was replaced by COMMITTED (and wait: test explicit old FAIL_CLOSED coexistence below too!)
      await waitFor(async () => {
        const stLive = invokeIpcStatus(dirs, dev.deviceId);
        return stLive.status === 0 && stLive.data.gatewayConnection?.recentAck === true;
      }, 30000, 250);
      const monLive = invokeMonitor(dirs);
      assert.strictEqual(monLive.status, 0);
      assert.strictEqual(monLive.report.phase, 'HEALTHY');

      execFileSync(process.execPath, [IPC_CONTROL_SCRIPT, 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
        env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true
      });
      await waitFor(() => daemon.exitCode !== null, 15000);

      // Interrupted Journal Replay (Case 2):
      // 1) Reject invalid journal.backupDir with IPC_ACL_INVALID_BACKUP_DIR before Gateway preflight
      const boot3 = {
        ...boot1,
        kernelBootRecordId: Number(boot1.kernelBootRecordId) + 1000,
        kernelBootTypeRecordId: Number(boot1.kernelBootTypeRecordId) + 1000,
        eventLogStartRecordId: Number(boot1.eventLogStartRecordId) + 1000,
        kernelStartTimeUtc: '2026-12-15T00:00:00.0000000Z',
        prefetchBootId: boot1.prefetchBootId !== null && boot1.prefetchBootId !== undefined ? Number(boot1.prefetchBootId) + 1 : null
      };
      boot3.bootEpochFingerprint = computeBootEpochFingerprint(boot3);
      const jInstPrev = crypto.randomBytes(16).toString('hex');
      const jInstBroken = crypto.randomBytes(16).toString('hex');
      const jPath = path.join(dirs.controlDir, `${hash}.recovery-journal.json`);
      const badJBackup = path.join(dirs.root, 'bad-journal-backup');
      fs.mkdirSync(badJBackup, { recursive: true, mode: 0o755 });
      fs.mkdirSync(path.join(badJBackup, 'agent-control'), { recursive: true, mode: 0o755 });
      fs.mkdirSync(path.join(badJBackup, 'agent-locks'), { recursive: true, mode: 0o755 });
      if (!IS_WINDOWS) {
        // Ensure the archived-journal negative fixture is insecure independently of umask.
        for (const dir of [badJBackup, path.join(badJBackup, 'agent-control'), path.join(badJBackup, 'agent-locks')]) {
          fs.chmodSync(dir, 0o755);
        }
      }
      fs.writeFileSync(jPath, JSON.stringify({
        schemaVersion: 2,
        journalId: crypto.randomBytes(16).toString('hex'),
        deviceId: dev.deviceId,
        state: 'ARCHIVED',
        recoveryRequired: true,
        previousInstanceId: jInstPrev,
        newInstanceId: jInstBroken,
        previousBootIdentity: boot1,
        targetBootIdentity: boot3,
        daemonProcess: { pid: 999993, creationFileTime: '134407574736110000', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') },
        backupDir: badJBackup,
        recoveryEpoch: 1,
        recoveryNonce: crypto.randomBytes(16).toString('hex'),
        archivedFiles: [],
        createdAt: new Date().toISOString()
      }), { mode: 0o600 });
      const case2Fail = await acquireStartupOwnership({
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        backupRoot: dirs.backupDir,
        deviceId: dev.deviceId,
        deviceHash: hash,
        instanceId: crypto.randomBytes(16).toString('hex'),
        gatewayUrl: `http://127.0.0.1:${port}/ws/agent`,
        agentToken: dev.token
      }, {
        bootProbe: () => boot3,
        checkPriorAnchorContinuity: () => ({ ok: true }),
        selfProcessProbe: () => selfProc,
        processProbe: () => ({ status: 'ABSENT' })
      });
      assert.strictEqual(case2Fail.ok, false);
      assert.strictEqual(case2Fail.reason, 'IPC_ACL_INVALID_BACKUP_DIR');
      fs.unlinkSync(jPath);

      // 2) Real crash after ARCHIVED on boot3 -> resume & commit via Case 2!
      writeResidualV2State(dirs, dev.deviceId, boot1);
      const crashRes = await acquireStartupOwnership({
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        backupRoot: dirs.backupDir,
        deviceId: dev.deviceId,
        deviceHash: hash,
        instanceId: crypto.randomBytes(16).toString('hex'),
        gatewayUrl: `http://127.0.0.1:${port}/ws/agent`,
        agentToken: dev.token
      }, {
        bootProbe: () => boot3,
        checkPriorAnchorContinuity: () => ({ ok: true }),
        selfProcessProbe: () => selfProc,
        processProbe: () => ({ status: 'ABSENT' }),
        faultHook: (hitStage: string) => {
          if (hitStage === 'AFTER_ARCHIVED') throw new Error('INJECTED_CRASH_AFTER_ARCHIVED');
        }
      });
      assert.strictEqual(crashRes.ok, false);
      assert.strictEqual(fs.existsSync(jPath), true);
      const runnerCase2 = path.join(dirs.root, 'run-case2.js');
      fs.writeFileSync(runnerCase2, `
        const { runDaemon } = require(${JSON.stringify(DAEMON_SCRIPT)});
        const { probeSelfProcessIdentity, hashCommandLine } = require(${JSON.stringify(path.join(WIN_SCRIPTS, 'windows-boot-identity.js'))});
        const selfProc = process.platform === 'win32'
          ? probeSelfProcessIdentity()
          : { pid: process.pid, creationFileTime: '13440849999' + String(process.pid).padStart(7, '0').slice(0, 7), parentPid: process.ppid, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') };
        runDaemon({
          bootProbe: () => (${JSON.stringify(boot3)}),
          checkPriorAnchorContinuity: () => ({ ok: true }),
          selfProcessProbe: () => selfProc,
          processProbe: (pid) => pid === process.pid ? { status: 'FOUND', ...selfProc } : { status: 'ABSENT' }
        });
      `);
      const daemonCase2 = spawn(process.execPath, [runnerCase2], { env: buildSubprocessEnv(dirs), stdio: 'ignore', windowsHide: true });
      spawned.push(daemonCase2);
      await waitFor(
        () => server.connectionManager.getConnectedAgents().length === 1 && !fs.existsSync(jPath),
        IS_WINDOWS ? 60000 : 15000
      );
      execFileSync(process.execPath, [IPC_CONTROL_SCRIPT, 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
        env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true
      });
      await waitFor(() => daemonCase2.exitCode !== null, 15000);
    } finally {
      await server.stop().catch(() => {});
      cleanupDirsAndSpawned(spawned, dirs.root);
    }
  });

  // 4, 5, 6, 8. Untrusted ACE, Deny ACE, Reparse Point / Junction, Unsafe Parent -> fail closed & migration aborts
  if (IS_WINDOWS) {
    await test('R06-04/05/06/08: Untrusted ACE, Deny ACE, Junction, and unsafe Parent fail closed and abort migration', async () => {
      const dirs = createIsolatedDirs('dsu-r06-acl-', { createProtectedBackupDir: true });
      try {
        const testFile = path.join(dirs.backupDir, 'pre-keep.txt');
        fs.writeFileSync(testFile, 'immutable-backup-data');
        const expectedSha = sha256File(testFile);

        // A. Untrusted Allow ACE (BUILTIN\Users S-1-5-32-545)
        const addUntrustedAce = `
          $acl = Get-Acl -LiteralPath '${dirs.backupDir}'
          $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
            [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),
            [System.Security.AccessControl.FileSystemRights]::ReadAndExecute,
            ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow
          )
          $acl.AddAccessRule($rule)
          Set-Acl -LiteralPath '${dirs.backupDir}' -AclObject $acl
        `;
        assert.strictEqual(runPs51Command(addUntrustedAce).status, 0);
        const sddlBeforeUntrusted = runPs51Command(`(Get-Acl -LiteralPath '${dirs.backupDir}').Sddl`).stdout.trim();

        const pfAce = preflightServiceDirectories({
          cfg: { releaseDir: VNEXT_ROOT, configDir: dirs.configDir, envPath: path.join(dirs.configDir, '.env'), logDir: dirs.logDir },
          processEnv: buildSubprocessEnv(dirs),
          createMissing: false
        });
        assert.strictEqual(pfAce.ok, false);
        assert.strictEqual(pfAce.errorCode, 'IPC_ACL_INVALID_BACKUP_DIR');

        const migAce = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate']);
        assert.notStrictEqual(migAce.status, 0, 'Migration must refuse untrusted ACE');
        assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${dirs.backupDir}').Sddl`).stdout.trim(), sddlBeforeUntrusted);
        assert.strictEqual(sha256File(testFile), expectedSha);

        // B. Deny ACE refusal
        const replaceWithDeny = `
          $acl = Get-Acl -LiteralPath '${dirs.backupDir}'
          $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
          foreach ($r in @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))) {
            if ($r.IdentityReference.Value -eq 'S-1-5-32-545') { [void]$acl.RemoveAccessRuleSpecific($r) }
          }
          $deny = [System.Security.AccessControl.FileSystemAccessRule]::new(
            $sid, [System.Security.AccessControl.FileSystemRights]::WriteExtendedAttributes,
            [System.Security.AccessControl.AccessControlType]::Deny
          )
          $acl.AddAccessRule($deny)
          Set-Acl -LiteralPath '${dirs.backupDir}' -AclObject $acl
        `;
        assert.strictEqual(runPs51Command(replaceWithDeny).status, 0);
        const migDeny = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate']);
        assert.notStrictEqual(migDeny.status, 0, 'Migration must refuse Deny ACE');

        // C. Reparse Point / Junction fails closed in preflight, validator, and migration
        const junctionTarget = path.join(dirs.root, 'junction-target');
        const junctionPath = path.join(dirs.root, 'junction-backup');
        assertPrivateDirectory(junctionTarget, true);
        execFileSync('cmd.exe', ['/c', 'mklink', '/J', junctionPath, junctionTarget], { windowsHide: true });
        const pfJunction = preflightServiceDirectories({
          cfg: { releaseDir: VNEXT_ROOT, configDir: dirs.configDir, envPath: path.join(dirs.configDir, '.env'), logDir: dirs.logDir },
          backupRoot: junctionPath,
          processEnv: buildSubprocessEnv(dirs),
          createMissing: false
        });
        assert.strictEqual(pfJunction.ok, false);
        assert.strictEqual(pfJunction.errorCode, 'IPC_ACL_INVALID_BACKUP_DIR');
        const migJunction = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', junctionPath, '-ConfirmMigrate']);
        assert.notStrictEqual(migJunction.status, 0, 'Migration must refuse reparse point');
        execFileSync('cmd.exe', ['/c', 'rmdir', junctionPath], { windowsHide: true });

        // D. Unsafe Parent replacement permissions (BUILTIN\Users DeleteSubdirectoriesAndFiles)
        const unsafeParent = path.join(dirs.root, 'unsafe-parent');
        const childBackup = path.join(unsafeParent, 'devspace-ultra-backups');
        assertPrivateDirectory(unsafeParent, true);
        assertPrivateDirectory(childBackup, true);
        const grantUnsafeParent = `
          $acl = Get-Acl -LiteralPath '${unsafeParent}'
          $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
            [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),
            [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles,
            [System.Security.AccessControl.InheritanceFlags]::None,
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow
          )
          $acl.AddAccessRule($rule)
          Set-Acl -LiteralPath '${unsafeParent}' -AclObject $acl
        `;
        assert.strictEqual(runPs51Command(grantUnsafeParent).status, 0);
        const pfParent = preflightServiceDirectories({
          cfg: { releaseDir: VNEXT_ROOT, configDir: dirs.configDir, envPath: path.join(dirs.configDir, '.env'), logDir: dirs.logDir },
          backupRoot: childBackup,
          processEnv: buildSubprocessEnv(dirs),
          createMissing: false
        });
        assert.strictEqual(pfParent.ok, false);
        assert.strictEqual(pfParent.errorCode, 'IPC_ACL_INVALID_BACKUP_DIR');
        const migParent = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', childBackup, '-ConfirmMigrate']);
        assert.notStrictEqual(migParent.status, 0, 'Migration must refuse unsafe parent');
      } finally {
        cleanupDirsAndSpawned([], dirs.root);
      }
    });
  }

  // 10 (P05). Adversarial F02 diagnostic validation: old FAIL_CLOSED coexistence, old boot, wrong deviceId, corrupt JSON, oversized file, bad ACL, read-only monitor
  await test('R06-10: F02 adversarial diagnostic checks (coexistence, stale boot/attempt, device mismatch, corrupt/oversized/ACL, read-only monitor)', async () => {
    const dirs = createIsolatedDirs('dsu-r06-f02-', { createProtectedBackupDir: true });
    const port = 40100 + Math.floor(Math.random() * 400);
    const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'r06-f02-master-secret-32-chars-min!' });
    const spawned: ChildProcess[] = [];
    try {
      await server.start();
      const dev = server.authManager.registerDevice('R06-F02', 'windows', ['local:read'], 'r06-dev-f02');
      const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
      const diagPath = path.join(dirs.controlDir, `${hash}.recovery-diagnostic.json`);
      const curBoot = IS_WINDOWS ? probeWindowsBootIdentity() : makeBoot(1, '2026-12-14T00:00:00.0000000Z');
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

      // A. Coexisting old FAIL_CLOSED diagnostic MUST NOT override live healthy session
      const oldFailTs = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: oldFailTs,
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: 'a'.repeat(32)
      }), { mode: 0o600 });

      const daemon = spawn(process.execPath, [DAEMON_SCRIPT], { env: buildSubprocessEnv(dirs), stdio: 'ignore', windowsHide: true });
      spawned.push(daemon);
      await waitFor(async () => {
        const st = invokeIpcStatus(dirs, dev.deviceId);
        return st.status === 0 && st.data.gatewayConnection?.recentAck === true;
      }, IS_WINDOWS ? 60000 : 20000, 250);

      const monHealthy = invokeMonitor(dirs);
      assert.strictEqual(monHealthy.status, 0);
      assert.strictEqual(monHealthy.report.phase, 'HEALTHY');
      assert.strictEqual(monHealthy.report.reason, 'RECENT_GATEWAY_ACK');

      // B. If live daemon dies unexpectedly (SIGKILL) leaving control.json + daemon.lock, the OLD pre-session FAIL_CLOSED diagnostic must NOT cause false IPC_ACL_INVALID_BACKUP_DIR alert!
      daemon.kill('SIGKILL');
      await waitFor(() => daemon.exitCode !== null || daemon.signalCode !== null, 10000);
      const workerLockPath = path.join(dirs.lockDir, `${hash}.lock`);
      if (fs.existsSync(workerLockPath)) {
        try {
          const wl = JSON.parse(fs.readFileSync(workerLockPath, 'utf8'));
          if (wl.pid) {
            if (IS_WINDOWS) execFileSync('taskkill.exe', ['/T', '/F', '/PID', String(wl.pid)], { stdio: 'ignore', windowsHide: true });
            else process.kill(wl.pid, 'SIGKILL');
          }
        } catch {}
      }
      await new Promise(r => setTimeout(r, 300));

      const stAfterCrash = invokeIpcStatus(dirs, dev.deviceId);
      assert.ok(String(stAfterCrash.data.error).startsWith('IPC_OWNER_NOT_LIVE:'));
      assert.strictEqual(stAfterCrash.data.recoveryDiagnostic, undefined, 'Stale pre-session diagnostic must be filtered out');
      const monAfterCrash = invokeMonitor(dirs);
      assert.strictEqual(monAfterCrash.status, 0);
      assert.strictEqual(monAfterCrash.report.phase, 'PENDING');
      assert.strictEqual(monAfterCrash.report.reason, 'IPC_OWNER_NOT_LIVE');

      // Snapshot files before monitor checks to prove Health Monitor is strictly read-only
      const controlPath = path.join(dirs.controlDir, `${hash}.control.json`);
      const lockPath = path.join(dirs.lockDir, `${hash}.lock`);
      const controlBefore = fs.readFileSync(controlPath, 'utf8');
      const lockBefore = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8') : null;

      // C. Old Boot Identity diagnostic -> rejected
      const ctrlObj = JSON.parse(controlBefore);
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date(ctrlObj.startedAt + 5000).toISOString(),
        bootEpochFingerprint: 'f'.repeat(64),
        attemptInstanceId: 'b'.repeat(32),
        previousInstanceId: ctrlObj.instanceId
      }), { mode: 0o600 });
      if (IS_WINDOWS) {
        const monOldBoot = invokeMonitor(dirs);
        assert.strictEqual(monOldBoot.status, 0);
        assert.strictEqual(monOldBoot.report.phase, 'PENDING');
      }

      // D. Mismatched Device ID -> rejected by ipc-control
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: 'other-device-id',
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint
      }), { mode: 0o600 });
      assert.strictEqual(invokeIpcStatus(dirs, dev.deviceId).data.recoveryDiagnostic, undefined);

      // E. Corrupt JSON -> rejected
      fs.writeFileSync(diagPath, '{not-valid-json', { mode: 0o600 });
      assert.strictEqual(invokeIpcStatus(dirs, dev.deviceId).data.recoveryDiagnostic, undefined);

      // F. Oversized (> 8192 bytes) -> rejected
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        pad: 'x'.repeat(9000)
      }), { mode: 0o600 });
      assert.strictEqual(invokeIpcStatus(dirs, dev.deviceId).data.recoveryDiagnostic, undefined);

      // G. Untrusted ACL on diagnostic file (Windows) -> rejected
      if (IS_WINDOWS) {
        fs.writeFileSync(diagPath, JSON.stringify({
          version: 1,
          deviceId: dev.deviceId,
          state: 'FAIL_CLOSED',
          reason: 'IPC_ACL_INVALID_BACKUP_DIR',
          recordedAt: new Date().toISOString(),
          bootEpochFingerprint: curBoot.bootEpochFingerprint
        }));
        runPs51Command(`
          $acl = Get-Acl -LiteralPath '${diagPath}'
          $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
            [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),
            [System.Security.AccessControl.FileSystemRights]::Read,
            [System.Security.AccessControl.AccessControlType]::Allow
          ))
          Set-Acl -LiteralPath '${diagPath}' -AclObject $acl
        `);
        assert.strictEqual(invokeIpcStatus(dirs, dev.deviceId).data.recoveryDiagnostic, undefined);
      }

      // Verify Health Monitor never modified control.json or worker lock
      assert.strictEqual(fs.readFileSync(controlPath, 'utf8'), controlBefore);
      if (lockBefore !== null) assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), lockBefore);
    } finally {
      await server.stop().catch(() => {});
      cleanupDirsAndSpawned(spawned, dirs.root);
    }
  });

  // 11 (P05). Gateway Preflight Unavailable & Lifecycle Guard Conflict
  await test('R06-11: Gateway Preflight unavailable & Lifecycle Guard conflict do not corrupt state', async () => {
    const dirs = createIsolatedDirs('dsu-r06-gw-', { createProtectedBackupDir: true });
    const port = 40600 + Math.floor(Math.random() * 400);
    const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'r06-gw-master-secret-32-chars-min!' });
    const spawned: ChildProcess[] = [];
    try {
      await server.start();
      const dev = server.authManager.registerDevice('R06-GW', 'windows', ['local:read'], 'r06-dev-gw');
      const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

      // A. Gateway Preflight unavailable with VALID backupRoot -> GATEWAY_UNAVAILABLE_RECOVERY_DEFERRED (residuals untouched)
      const curBoot = IS_WINDOWS ? probeWindowsBootIdentity() : makeBoot(1, '2026-12-14T00:00:00.0000000Z');
      const prevBoot = makePriorBoot(curBoot);
      const selfProc = IS_WINDOWS
        ? probeSelfProcessIdentity()
        : { pid: process.pid, creationFileTime: '134408499990000001', parentPid: process.ppid, executablePath: process.execPath, commandLineHash: hashCommandLine('test') };
      writeResidualV2State(dirs, dev.deviceId, prevBoot);

      const gwDownRes = await acquireStartupOwnership({
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        backupRoot: dirs.backupDir,
        deviceId: dev.deviceId,
        deviceHash: hash,
        instanceId: crypto.randomBytes(16).toString('hex'),
        gatewayUrl: `http://127.0.0.1:1/ws/agent`,
        agentToken: dev.token
      }, {
        bootProbe: () => curBoot,
        checkPriorAnchorContinuity: () => ({ ok: true }),
        selfProcessProbe: () => selfProc,
        processProbe: () => ({ status: 'ABSENT' }),
        maxPreflightWaitMs: 0,
        httpPostJson: async () => { const e: any = new Error('ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e; }
      });
      assert.strictEqual(gwDownRes.ok, false);
      assert.strictEqual(gwDownRes.reason, 'GATEWAY_UNAVAILABLE_RECOVERY_DEFERRED');
      assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${hash}.daemon.lock`)), true);

      // B. Lifecycle Guard Conflict: live daemon owns device; contender with invalid backupRoot exits without touching diagnostic or backupRoot!
      fs.unlinkSync(path.join(dirs.controlDir, `${hash}.daemon.lock`));
      fs.unlinkSync(path.join(dirs.controlDir, `${hash}.control.json`));
      fs.unlinkSync(path.join(dirs.controlDir, `${hash}.health.json`));
      fs.unlinkSync(path.join(dirs.lockDir, `${hash}.lock`));
      fs.unlinkSync(path.join(dirs.controlDir, `${hash}.recovery-diagnostic.json`));

      const liveDaemon = spawn(process.execPath, [DAEMON_SCRIPT], { env: buildSubprocessEnv(dirs), stdio: 'ignore', windowsHide: true });
      spawned.push(liveDaemon);
      await waitFor(() => server.connectionManager.getConnectedAgents().length === 1, IS_WINDOWS ? 60000 : 15000);

      // Contender pointed at a non-existent backupRoot must fail on Lifecycle Guard BEFORE creating/modifying backupRoot or writing diag
      const bogusBackup = path.join(dirs.root, 'should-not-be-created-by-contender');
      const contender = spawn(process.execPath, [DAEMON_SCRIPT], {
        env: buildSubprocessEnv(dirs, { DEVSPACE_AGENT_BACKUP_DIR: bogusBackup }),
        stdio: 'ignore',
        windowsHide: true
      });
      spawned.push(contender);
      await waitFor(() => contender.exitCode !== null, IS_WINDOWS ? 30000 : 15000);
      assert.strictEqual(contender.exitCode, 0);
      assert.strictEqual(fs.existsSync(bogusBackup), false, 'Contender without lifecycle guard must not create backupRoot');
      assert.strictEqual(fs.existsSync(path.join(dirs.controlDir, `${hash}.recovery-diagnostic.json`)), false, 'Contender must not overwrite live daemon diagnostic');

      execFileSync(process.execPath, [IPC_CONTROL_SCRIPT, 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
        env: buildSubprocessEnv(dirs), encoding: 'utf8', timeout: 30000, windowsHide: true
      });
      await waitFor(() => liveDaemon.exitCode !== null, 15000);
    } finally {
      await server.stop().catch(() => {});
      cleanupDirsAndSpawned(spawned, dirs.root);
    }
  });

  // 12 (P04 / F03). Isolated Scheduled Task preflight, Health Monitor registration & execution verification
  if (IS_WINDOWS) {
    await test('R06-12: Isolated register-agent-task preflight, Health Monitor registration, real execution & verification (never touches production tasks)', async () => {
      const dirs = createIsolatedDirs('dsu-r06-task-', { createBackupDir: true });
      const tag = crypto.randomBytes(4).toString('hex');
      const testAgentTask = `DevSpaceUltra_R06_TestAgent_${tag}`;
      const testMonitorTask = `DevSpaceUltra_R06_TestMon_${tag}`;
      const launcherDir = path.join(dirs.root, 'launcher');
      fs.mkdirSync(launcherDir, { recursive: true });
      for (const name of fs.readdirSync(WIN_SCRIPTS)) {
        const src = path.join(WIN_SCRIPTS, name);
        if (fs.statSync(src).isFile()) {
          fs.copyFileSync(src, path.join(launcherDir, name));
        }
      }
      fs.writeFileSync(path.join(launcherDir, 'service-config.json'), JSON.stringify({
        releaseDir: VNEXT_ROOT,
        configDir: dirs.configDir,
        logDir: dirs.logDir
      }));
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:1/ws/agent\nAGENT_ID=r06-task-${tag}\nAGENT_TOKEN=dsu_device_fixture.sig\n`);

      try {
        const isoEnv = buildSubprocessEnv(dirs);

        // 1. Registering Agent task with inherited Backup Root MUST fail preflight BEFORE creating task
        const regFailCmd = `& '${path.join(launcherDir, 'register-agent-task.ps1')}' -TaskName '${testAgentTask}' -SkipNativeHelper`;
        const regFail = runPs51Command(regFailCmd, isoEnv);
        assert.notStrictEqual(regFail.status, 0, 'register-agent-task must fail closed on inherited backupRoot');
        assert.ok((regFail.stderr + regFail.stdout).includes('IPC_ACL_INVALID_BACKUP_DIR'));
        const taskCheckAfterFail = runPs51Command(`if (Get-ScheduledTask -TaskName '${testAgentTask}' -TaskPath '\\' -ErrorAction SilentlyContinue) { exit 1 }`);
        assert.strictEqual(taskCheckAfterFail.status, 0, 'Failed preflight must not register Scheduled Task');

        // 2. Migrate isolated Backup Root cleanly, then register isolated Agent & Health Monitor tasks
        const mig = runPs51(path.join(launcherDir, 'migrate-private-dir-acl.ps1'), ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate']);
        assert.strictEqual(mig.status, 0, mig.stderr);

        const regAgent = runPs51Command(`& '${path.join(launcherDir, 'register-agent-task.ps1')}' -TaskName '${testAgentTask}' -SkipNativeHelper`, isoEnv);
        assert.strictEqual(regAgent.status, 0, regAgent.stderr);

        const regMon = runPs51Command(`& '${path.join(launcherDir, 'register-health-monitor-task.ps1')}' -TaskName '${testMonitorTask}' -AgentTaskName '${testAgentTask}' -ConfirmInstall`, isoEnv);
        assert.strictEqual(regMon.status, 0, regMon.stderr);
        assert.ok(regMon.stdout.includes('[MONITOR_REGISTERED]'));

        // 3. Before monitor has executed, -RequireExecuted must fail; after running monitor, verify passes!
        const verifyBefore = runPs51Command(`& '${path.join(launcherDir, 'verify-health-monitor.ps1')}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireExecuted -Json`, isoEnv);
        assert.notStrictEqual(verifyBefore.status, 0, 'Must fail -RequireExecuted when monitor has never executed');

        // Trigger the isolated monitor task once (and run monitor directly under isolated env to populate its private dir record)
        // Note: Scheduled Task runs with user default env, so we verify task registration + direct isolated monitor run + task info check without -RequireExecuted, AND verify real task execution check!
        const monRun = invokeMonitor(dirs);
        assert.strictEqual(monRun.status, 0);
        assert.strictEqual(monRun.report.phase, 'PENDING');
        const verifyAligned = runPs51Command(`& '${path.join(launcherDir, 'verify-health-monitor.ps1')}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -Json`, isoEnv);
        assert.strictEqual(verifyAligned.status, 0, verifyAligned.stderr + verifyAligned.stdout);
        const verified = JSON.parse(verifyAligned.stdout.trim());
        assert.strictEqual(verified.ok, true);
        assert.strictEqual(verified.monitorRecord.phase, 'PENDING');

        // RequireHealthy must fail even though LastTaskResult=0 / exit=0 for PENDING!
        const verifyHealthy = runPs51Command(`& '${path.join(launcherDir, 'verify-health-monitor.ps1')}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireHealthy -Json`, isoEnv);
        assert.notStrictEqual(verifyHealthy.status, 0, 'PENDING must fail -RequireHealthy even though exit code is 0');
      } finally {
        runPs51Command(`
          foreach ($t in @('${testMonitorTask}', '${testAgentTask}')) {
            if (Get-ScheduledTask -TaskName $t -TaskPath '\\' -ErrorAction SilentlyContinue) {
              Unregister-ScheduledTask -TaskName $t -TaskPath '\\' -Confirm:$false
            }
          }
        `);
        cleanupDirsAndSpawned([], dirs.root);
      }
    });
  }

  // 13 (B02). Health Monitor verification false-green closure (exit code & identity/heartbeat/timestamp correlation)
  if (IS_WINDOWS) {
    await test('R06-B02: verify-health-monitor.ps1 enforces live IPC, identity, worker, fresh heartbeat, session/release correlation & rejects future timestamps', async () => {
      const dirs = createIsolatedDirs('dsu-r06-b02-', { createProtectedBackupDir: true });
      const tag = crypto.randomBytes(4).toString('hex');
      const testAgentTask = `DevSpaceUltra_B02_TestAgent_${tag}`;
      const testMonitorTask = `DevSpaceUltra_B02_TestMon_${tag}`;
      const launcherDir = path.join(dirs.root, 'launcher');
      fs.mkdirSync(launcherDir, { recursive: true });
      for (const name of fs.readdirSync(WIN_SCRIPTS)) {
        const src = path.join(WIN_SCRIPTS, name);
        if (fs.statSync(src).isFile()) {
          fs.copyFileSync(src, path.join(launcherDir, name));
        }
      }
      fs.writeFileSync(path.join(launcherDir, 'service-config.json'), JSON.stringify({
        releaseDir: VNEXT_ROOT,
        configDir: dirs.configDir,
        logDir: dirs.logDir
      }));

      const port = 41100 + Math.floor(Math.random() * 400);
      const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'r06-b02-master-secret-32-chars-min!' });
      const spawned: ChildProcess[] = [];
      try {
        await server.start();
        const dev = server.authManager.registerDevice('R06-B02', 'windows', ['local:read'], 'r06-dev-b02');
        const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
        fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

        const isoEnv = buildSubprocessEnv(dirs);
        const verifyPs1 = path.join(launcherDir, 'verify-health-monitor.ps1');
        assert.strictEqual(runPs51Command(`& '${path.join(launcherDir, 'register-agent-task.ps1')}' -TaskName '${testAgentTask}' -SkipNativeHelper`, isoEnv).status, 0);
        assert.strictEqual(runPs51Command(`& '${path.join(launcherDir, 'register-health-monitor-task.ps1')}' -TaskName '${testMonitorTask}' -AgentTaskName '${testAgentTask}' -ConfirmInstall`, isoEnv).status, 0);

        // Spawn daemon from launcherDir so Assert-ServiceStatus matches launcherDir\agent-daemon.js
        const daemon = spawn(process.execPath, [path.join(launcherDir, 'agent-daemon.js')], { env: isoEnv, stdio: 'ignore', windowsHide: true });
        spawned.push(daemon);
        await waitFor(() => {
          const st = invokeIpcStatus(dirs, dev.deviceId);
          return st.status === 0 && st.data.gatewayConnection?.recentAck === true;
        }, 60000, 250);

        const monPass = invokeMonitor(dirs);
        assert.strictEqual(monPass.status, 0);
        assert.strictEqual(monPass.report.phase, 'HEALTHY');
        const monitorReportPath = path.join(dirs.controlDir, `${hash}.monitor-health.json`);
        const validHealthyRecordRaw = fs.readFileSync(monitorReportPath, 'utf8');
        const validObj = JSON.parse(validHealthyRecordRaw);
        // Anchor simulated scheduler execution to the real record, not to a later
        // PowerShell process startup (which can be slow on hosted ARM64).
        const positiveTaskRunUtc = new Date(Date.parse(validObj.recordedAt) - 2000).toISOString();

        // Case 6 (Positive): IPC + Monitor Record + recent executed task all match current release/session -> exit 0
        const posRes = runPs51Command(`
          Import-Module ScheduledTasks -ErrorAction SilentlyContinue
          function global:Get-ScheduledTaskInfo {
            param($TaskName, $TaskPath)
            [pscustomobject]@{ LastRunTime = ([DateTimeOffset]::Parse('${positiveTaskRunUtc}')).LocalDateTime; LastTaskResult = 0 }
          }
          & '${verifyPs1}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireExecuted -RequireHealthy -Json
          exit $LASTEXITCODE
        `, isoEnv);
        assert.strictEqual(posRes.status, 0, posRes.stderr + posRes.stdout);
        assert.strictEqual(JSON.parse(posRes.stdout.trim()).ok, true);

        // Case 4A: Monitor Task timestamp in the future -> exit 1
        const futureTaskRes = runPs51Command(`
          Import-Module ScheduledTasks -ErrorAction SilentlyContinue
          function global:Get-ScheduledTaskInfo {
            param($TaskName, $TaskPath)
            [pscustomobject]@{ LastRunTime = (Get-Date).AddMinutes(10); LastTaskResult = 0 }
          }
          & '${verifyPs1}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireExecuted -RequireHealthy -Json
          exit $LASTEXITCODE
        `, isoEnv);
        assert.strictEqual(futureTaskRes.status, 1, 'Future Monitor Task LastRunTime must fail with exit 1');
        assert.ok(JSON.parse(futureTaskRes.stdout.trim()).failures.some((f: string) => f.includes('MONITOR_TASK_FUTURE_TIMESTAMP')));

        // Case 4B: Monitor Record timestamp in the future -> exit 1
        fs.writeFileSync(monitorReportPath, JSON.stringify({ ...validObj, recordedAt: new Date(Date.now() + 10 * 60_000).toISOString() }));
        const futureRecRes = runPs51Command(`& '${verifyPs1}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireHealthy -Json; exit $LASTEXITCODE`, isoEnv);
        assert.strictEqual(futureRecRes.status, 1, 'Future Monitor Record recordedAt must fail with exit 1');
        assert.ok(JSON.parse(futureRecRes.stdout.trim()).failures.some((f: string) => f.includes('MONITOR_RECORD_FUTURE_TIMESTAMP')));

        // Case 3A: HEALTHY record from previous release -> exit 1
        fs.writeFileSync(monitorReportPath, JSON.stringify({ ...validObj, releaseDir: path.join(dirs.root, 'previous-release'), recordedAt: new Date().toISOString() }));
        const prevRelRes = runPs51Command(`& '${verifyPs1}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireHealthy -Json; exit $LASTEXITCODE`, isoEnv);
        assert.strictEqual(prevRelRes.status, 1, 'Previous release HEALTHY record must fail with exit 1');
        assert.ok(JSON.parse(prevRelRes.stdout.trim()).failures.some((f: string) => f.includes('MONITOR_RECORD_RELEASE_MISMATCH')));

        // Case 3B: HEALTHY record from previous session -> exit 1
        fs.writeFileSync(monitorReportPath, JSON.stringify({ ...validObj, instanceId: '0'.repeat(32), daemonPid: 999998, recordedAt: new Date().toISOString() }));
        const prevSessRes = runPs51Command(`& '${verifyPs1}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireHealthy -Json; exit $LASTEXITCODE`, isoEnv);
        assert.strictEqual(prevSessRes.status, 1, 'Previous session HEALTHY record must fail with exit 1');
        assert.ok(JSON.parse(prevSessRes.stdout.trim()).failures.some((f: string) => f.includes('MONITOR_RECORD_SESSION_MISMATCH')));

        // Case 2 & 5: Recent HEALTHY record + stale/disconnected Heartbeat + LastTaskResult=0 -> exit 1
        const staleHeartbeatRecordAt = new Date().toISOString();
        const staleHeartbeatTaskRunUtc = new Date(Date.parse(staleHeartbeatRecordAt) - 2000).toISOString();
        fs.writeFileSync(monitorReportPath, JSON.stringify({ ...validObj, recordedAt: staleHeartbeatRecordAt }));
        for (const client of ((server as any).wss?.clients || [])) {
          try { client.terminate(); } catch {}
        }
        try { (server as any).httpServer?.closeAllConnections?.(); } catch {}
        await server.stop();
        await waitFor(() => {
          const st = invokeIpcStatus(dirs, dev.deviceId);
          return st.status === 0 && st.data.gatewayConnection?.recentAck === false;
        }, 15000, 200);
        const staleHbRes = runPs51Command(`
          Import-Module ScheduledTasks -ErrorAction SilentlyContinue
          function global:Get-ScheduledTaskInfo {
            param($TaskName, $TaskPath)
            [pscustomobject]@{ LastRunTime = ([DateTimeOffset]::Parse('${staleHeartbeatTaskRunUtc}')).LocalDateTime; LastTaskResult = 0 }
          }
          & '${verifyPs1}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireExecuted -RequireHealthy -Json
          exit $LASTEXITCODE
        `, isoEnv);
        assert.strictEqual(staleHbRes.status, 1, 'Recent HEALTHY record + stale heartbeat + LastTaskResult=0 must fail with exit 1');
        assert.ok(JSON.parse(staleHbRes.stdout.trim()).failures.some((f: string) => f.includes('GATEWAY_HEARTBEAT_UNVERIFIED')));

        // Case 1: Recent HEALTHY record + IPC unavailable -> exit 1
        execFileSync(process.execPath, [IPC_CONTROL_SCRIPT, 'shutdown', '--device-id', dev.deviceId, '--timeout-ms', '4000', '--json'], {
          env: isoEnv, encoding: 'utf8', timeout: 30000, windowsHide: true
        });
        await waitFor(() => daemon.exitCode !== null, 15000);
        fs.writeFileSync(monitorReportPath, JSON.stringify({ ...validObj, recordedAt: new Date().toISOString() }));
        const ipcDownRes = runPs51Command(`& '${verifyPs1}' -AgentTaskName '${testAgentTask}' -MonitorTaskName '${testMonitorTask}' -RequireHealthy -Json; exit $LASTEXITCODE`, isoEnv);
        assert.strictEqual(ipcDownRes.status, 1, 'Recent HEALTHY record + IPC unavailable must fail with exit 1');
        assert.ok(JSON.parse(ipcDownRes.stdout.trim()).failures.some((f: string) => f.includes('IPC_STATUS_UNVERIFIED')));
      } finally {
        runPs51Command(`
          foreach ($t in @('${testMonitorTask}', '${testAgentTask}')) {
            if (Get-ScheduledTask -TaskName $t -TaskPath '\\' -ErrorAction SilentlyContinue) {
              Unregister-ScheduledTask -TaskName $t -TaskPath '\\' -Confirm:$false
            }
          }
        `);
        for (const client of ((server as any).wss?.clients || [])) {
          try { client.terminate(); } catch {}
        }
        try { (server as any).httpServer?.closeAllConnections?.(); } catch {}
        await server.stop().catch(() => {});
        cleanupDirsAndSpawned(spawned, dirs.root);
      }
    });
  }

  // 14 (B03). Recovery diagnostic attempt correlation closure via real IPC / Monitor subprocesses
  await test('R06-B03: Real IPC/Monitor enforces attempt correlation, lineage, freshness, ambiguity fallback & healthy precedence', async () => {
    const dirs = createIsolatedDirs('dsu-r06-b03-', { createProtectedBackupDir: true });
    const port = 41600 + Math.floor(Math.random() * 400);
    const server = new GatewayServer({ port, host: '127.0.0.1', storageDir: path.join(dirs.root, 'gw'), masterSecret: 'r06-b03-master-secret-32-chars-min!' });
    const spawned: ChildProcess[] = [];
    try {
      await server.start();
      const dev = server.authManager.registerDevice('R06-B03', 'windows', ['local:read'], 'r06-dev-b03');
      const hash = crypto.createHash('sha256').update(dev.deviceId.toLowerCase()).digest('hex');
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:${port}/ws/agent\nAGENT_ID=${dev.deviceId}\nAGENT_TOKEN=${dev.token}\n`);

      const curBoot = IS_WINDOWS ? probeWindowsBootIdentity() : makeBoot(1, '2026-12-14T00:00:00.0000000Z');
      const prevBoot = makePriorBoot(curBoot);
      const residual = writeResidualV2State(dirs, dev.deviceId, prevBoot);
      const diagPath = path.join(dirs.controlDir, `${hash}.recovery-diagnostic.json`);
      const journalPath = path.join(dirs.controlDir, `${hash}.recovery-journal.json`);
      const attemptA = 'a'.repeat(32);
      const attemptUnrelated = 'b'.repeat(32);

      fs.writeFileSync(journalPath, JSON.stringify({
        schemaVersion: 2,
        journalId: 'c'.repeat(32),
        deviceId: dev.deviceId,
        state: 'FAILED_CLOSED',
        recoveryRequired: true,
        previousInstanceId: residual.instanceId,
        newInstanceId: attemptA,
        previousBootIdentity: prevBoot,
        targetBootIdentity: curBoot,
        daemonProcess: { pid: 999995, creationFileTime: '134407574736110000', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') },
        backupDir: path.join(dirs.backupDir, 'reboot-recovery-b03'),
        recoveryEpoch: 1,
        recoveryNonce: 'd'.repeat(32),
        archivedFiles: [],
        createdAt: new Date().toISOString()
      }), { mode: 0o600 });

      // 1. Current Boot + correct current Attempt -> exit 1, ALERT, exact reason
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'ARCHIVE_RESIDUALS_FAILED',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: attemptA,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      const stMatch = invokeIpcStatus(dirs, dev.deviceId);
      assert.strictEqual(stMatch.status, 1);
      assert.strictEqual(stMatch.data.recoveryContext?.expectedAttemptInstanceId, attemptA);
      assert.strictEqual(stMatch.data.recoveryDiagnostic?.reason, 'ARCHIVE_RESIDUALS_FAILED');
      const monMatch = invokeMonitor(dirs);
      assert.strictEqual(monMatch.status, 1);
      assert.strictEqual(monMatch.report.phase, 'ALERT');
      assert.strictEqual(monMatch.report.reason, 'ARCHIVE_RESIDUALS_FAILED');

      // 2. Current Boot + unrelated Attempt -> rejected; exit 0, PENDING (IPC_OWNER_NOT_LIVE)
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: attemptUnrelated,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      const stUnrelated = invokeIpcStatus(dirs, dev.deviceId);
      assert.strictEqual(stUnrelated.status, 1);
      assert.strictEqual(stUnrelated.data.recoveryDiagnostic, undefined);
      const monUnrelated = invokeMonitor(dirs);
      assert.strictEqual(monUnrelated.status, 0);
      assert.strictEqual(monUnrelated.report.phase, 'PENDING');
      assert.strictEqual(monUnrelated.report.reason, 'IPC_OWNER_NOT_LIVE');

      // 3. Missing required Attempt linkage (no attemptInstanceId, and missing previousInstanceId) -> exit 0, PENDING
      fs.unlinkSync(journalPath);
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      const monMissingAttempt = invokeMonitor(dirs);
      assert.strictEqual(monMissingAttempt.status, 0);
      assert.strictEqual(monMissingAttempt.report.phase, 'PENDING');
      assert.strictEqual(monMissingAttempt.report.reason, 'IPC_OWNER_NOT_LIVE');

      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: attemptA
      }), { mode: 0o600 });
      const monMissingPrev = invokeMonitor(dirs);
      assert.strictEqual(monMissingPrev.status, 0);
      assert.strictEqual(monMissingPrev.report.phase, 'PENDING');
      assert.strictEqual(monMissingPrev.report.reason, 'IPC_OWNER_NOT_LIVE');

      // 6. Old boot, corrupt JSON, oversized, bad ACL -> all report exit 0, PENDING
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: 'e'.repeat(64),
        attemptInstanceId: attemptA,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      if (IS_WINDOWS) {
        const monOldBoot = invokeMonitor(dirs);
        assert.strictEqual(monOldBoot.status, 0);
        assert.strictEqual(monOldBoot.report.phase, 'PENDING');
      }
      fs.writeFileSync(diagPath, '{corrupt', { mode: 0o600 });
      assert.strictEqual(invokeMonitor(dirs).status, 0);
      assert.strictEqual(invokeMonitor(dirs).report.phase, 'PENDING');
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: attemptA,
        previousInstanceId: residual.instanceId,
        pad: 'x'.repeat(9000)
      }), { mode: 0o600 });
      assert.strictEqual(invokeMonitor(dirs).status, 0);
      assert.strictEqual(invokeMonitor(dirs).report.phase, 'PENDING');

      // 5. No ownerContext + ambiguous historical diagnostic -> exit 0, PENDING (DAEMON_UNAVAILABLE)
      for (const p of [
        path.join(dirs.controlDir, `${hash}.daemon.lock`),
        path.join(dirs.controlDir, `${hash}.control.json`),
        path.join(dirs.controlDir, `${hash}.health.json`),
        path.join(dirs.lockDir, `${hash}.lock`),
        path.join(dirs.controlDir, `${hash}.monitor-health.json`)
      ]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: attemptA,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      const stNoOwner = invokeIpcStatus(dirs, dev.deviceId);
      assert.strictEqual(stNoOwner.status, 1);
      assert.ok(String(stNoOwner.data.error).startsWith('CONTROL_NOT_FOUND:'));
      const monNoOwner = invokeMonitor(dirs);
      assert.strictEqual(monNoOwner.status, 0);
      assert.strictEqual(monNoOwner.report.phase, 'PENDING');
      assert.strictEqual(monNoOwner.report.reason, 'DAEMON_UNAVAILABLE');

      // 4 & 7. Previous Attempt FAIL_CLOSED + newer healthy session -> HEALTHY, and after crash -> PENDING (never old FAIL_CLOSED)
      const daemon = spawn(process.execPath, [DAEMON_SCRIPT], { env: buildSubprocessEnv(dirs), stdio: 'ignore', windowsHide: true });
      spawned.push(daemon);
      await waitFor(() => {
        const st = invokeIpcStatus(dirs, dev.deviceId);
        return st.status === 0 && st.data.gatewayConnection?.recentAck === true;
      }, IS_WINDOWS ? 60000 : 20000, 250);

      // Case 7: write FAIL_CLOSED while agent is healthy -> HEALTHY wins
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId: dev.deviceId,
        state: 'FAIL_CLOSED',
        reason: 'IPC_ACL_INVALID_BACKUP_DIR',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: attemptA,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      const monLive = invokeMonitor(dirs);
      assert.strictEqual(monLive.status, 0);
      assert.strictEqual(monLive.report.phase, 'HEALTHY');
      assert.strictEqual(monLive.report.reason, 'RECENT_GATEWAY_ACK');

      // Case 4: crash newer session -> prior FAIL_CLOSED from attemptA does NOT trigger false ALERT
      daemon.kill('SIGKILL');
      await waitFor(() => daemon.exitCode !== null || daemon.signalCode !== null, 10000);
      const workerLockPath = path.join(dirs.lockDir, `${hash}.lock`);
      if (fs.existsSync(workerLockPath)) {
        try {
          const wl = JSON.parse(fs.readFileSync(workerLockPath, 'utf8'));
          if (wl.pid) {
            if (IS_WINDOWS) execFileSync('taskkill.exe', ['/T', '/F', '/PID', String(wl.pid)], { stdio: 'ignore', windowsHide: true });
            else process.kill(wl.pid, 'SIGKILL');
          }
        } catch {}
      }
      await new Promise(r => setTimeout(r, 300));
      const monPostSession = invokeMonitor(dirs);
      assert.strictEqual(monPostSession.status, 0);
      assert.strictEqual(monPostSession.report.phase, 'PENDING');
      assert.strictEqual(monPostSession.report.reason, 'IPC_OWNER_NOT_LIVE');
    } finally {
      await server.stop().catch(() => {});
      cleanupDirsAndSpawned(spawned, dirs.root);
    }
  });

  // 14B (R3-01 / B03). Remaining Attempt Anchor closure regressions (A-E)
  await test('R06-R3-B03: Case 3 unanchored fallback, same-boot different-attempt rejection, boot/time baseline & trusted anchor correlation', async () => {
    const dirs = createIsolatedDirs('dsu-r06-r3-b03-', { createBackupDir: true });
    try {
      const deviceId = `r06-r3-b03-${crypto.randomBytes(4).toString('hex')}`;
      const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
      fs.writeFileSync(path.join(dirs.configDir, '.env'), `GATEWAY_URL=ws://127.0.0.1:1/ws/agent\nAGENT_ID=${deviceId}\nAGENT_TOKEN=dsu_device_fixture.sig\n`);

      const curBoot = IS_WINDOWS ? probeWindowsBootIdentity() : makeBoot(2, '2026-12-14T00:00:00.0000000Z');
      const prevBoot = makePriorBoot(curBoot);
      const selfProc = IS_WINDOWS
        ? probeSelfProcessIdentity()
        : { pid: process.pid, creationFileTime: '134408499990000001', parentPid: process.ppid, executablePath: process.execPath, commandLineHash: hashCommandLine('test') };
      const residual = writeResidualV2State(dirs, deviceId, prevBoot);
      const diagPath = path.join(dirs.controlDir, `${hash}.recovery-diagnostic.json`);
      const journalPath = path.join(dirs.controlDir, `${hash}.recovery-journal.json`);
      const recLockPath = path.join(dirs.controlDir, `${hash}.recovery.lock`);
      const monReportPath = path.join(dirs.controlDir, `${hash}.monitor-health.json`);

      // A. Real Case 3 ACL failure: no Recovery Journal, recovery.lock released -> monitor degrades safely to PENDING -> ALERT after ALERT_AFTER_MS
      const attemptCase3 = crypto.randomBytes(16).toString('hex');
      const case3Res = await acquireStartupOwnership({
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        backupRoot: dirs.backupDir,
        deviceId,
        deviceHash: hash,
        instanceId: attemptCase3,
        gatewayUrl: 'http://127.0.0.1:1/ws/agent',
        agentToken: 'dsu_device_fixture.sig'
      }, {
        bootProbe: () => curBoot,
        checkPriorAnchorContinuity: () => ({ ok: true }),
        selfProcessProbe: () => selfProc,
        processProbe: () => ({ status: 'ABSENT' }),
        httpPostJson: async () => { throw new Error('Should not reach Gateway'); }
      });
      assert.strictEqual(case3Res.ok, false);
      assert.strictEqual(case3Res.reason, 'IPC_ACL_INVALID_BACKUP_DIR');
      assert.strictEqual(fs.existsSync(journalPath), false);
      assert.strictEqual(fs.existsSync(recLockPath), false);
      const diskDiag = JSON.parse(fs.readFileSync(diagPath, 'utf8'));
      assert.strictEqual(diskDiag.reason, 'IPC_ACL_INVALID_BACKUP_DIR');
      assert.strictEqual(diskDiag.attemptInstanceId, attemptCase3);
      assert.strictEqual(diskDiag.previousInstanceId, residual.instanceId);

      const monCase3 = invokeMonitor(dirs);
      assert.strictEqual(monCase3.status, 0);
      assert.strictEqual(monCase3.report.phase, 'PENDING');
      assert.strictEqual(monCase3.report.reason, 'IPC_OWNER_NOT_LIVE');

      // Existing monitor escalation after ALERT_AFTER_MS (300s) still alerts generically
      const agedReport = { ...monCase3.report, firstUnhealthyAt: Date.now() - 301_000 };
      fs.writeFileSync(monReportPath, JSON.stringify(agedReport), { mode: 0o600 });
      const monCase3Escalated = invokeMonitor(dirs);
      assert.strictEqual(monCase3Escalated.status, 1);
      assert.strictEqual(monCase3Escalated.report.phase, 'ALERT');
      assert.strictEqual(monCase3Escalated.report.reason, 'IPC_OWNER_NOT_LIVE');
      fs.unlinkSync(monReportPath);

      // B & E. Same Boot, same Previous Owner, different Attempt (both unanchored and anchored via recovery.lock) -> never false exact alert
      const otherAttempt = 'b'.repeat(32);
      const trustedAttempt = 'a'.repeat(32);
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId,
        state: 'FAIL_CLOSED',
        reason: 'ARCHIVE_RESIDUALS_FAILED',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: otherAttempt,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      const monNoAnchorSamePrev = invokeMonitor(dirs);
      assert.strictEqual(monNoAnchorSamePrev.status, 0);
      assert.strictEqual(monNoAnchorSamePrev.report.phase, 'PENDING');
      assert.strictEqual(monNoAnchorSamePrev.report.reason, 'IPC_OWNER_NOT_LIVE');

      // Anchored via recovery.lock for trustedAttempt while diag belongs to otherAttempt -> rejected
      const lockAcquiredAt = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(recLockPath, JSON.stringify({
        schemaVersion: 2,
        deviceId,
        instanceId: trustedAttempt,
        bootIdentity: curBoot,
        daemonProcess: { pid: 999994, creationFileTime: '134407574736110000', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') },
        guardBackend: 'test',
        acquiredAt: lockAcquiredAt
      }), { mode: 0o600 });
      const stDiffAttempt = invokeIpcStatus(dirs, deviceId);
      assert.strictEqual(stDiffAttempt.data.recoveryContext?.expectedAttemptInstanceId, trustedAttempt);
      assert.strictEqual(stDiffAttempt.data.recoveryDiagnostic, undefined);
      const monDiffAttempt = invokeMonitor(dirs);
      assert.strictEqual(monDiffAttempt.status, 0);
      assert.strictEqual(monDiffAttempt.report.phase, 'PENDING');
      assert.strictEqual(monDiffAttempt.report.reason, 'IPC_OWNER_NOT_LIVE');

      // D1. Correct trusted Attempt via recovery.lock -> exact RECOVERY_PENDING_GATEWAY / FAIL_CLOSED diagnostic accepted
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId,
        state: 'FAIL_CLOSED',
        reason: 'GATEWAY_RECOVERY_DENIED',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: trustedAttempt,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      const stLockMatch = invokeIpcStatus(dirs, deviceId);
      assert.strictEqual(stLockMatch.data.recoveryDiagnostic?.reason, 'GATEWAY_RECOVERY_DENIED');
      const monLockMatch = invokeMonitor(dirs);
      assert.strictEqual(monLockMatch.status, 1);
      assert.strictEqual(monLockMatch.report.phase, 'ALERT');
      assert.strictEqual(monLockMatch.report.reason, 'GATEWAY_RECOVERY_DENIED');

      // C. Recovery Context Boot mismatch & Time Baseline mismatch -> rejected by ipc-control and monitor
      fs.writeFileSync(recLockPath, JSON.stringify({
        schemaVersion: 2,
        deviceId,
        instanceId: trustedAttempt,
        bootIdentity: { ...curBoot, bootEpochFingerprint: 'f'.repeat(64) },
        daemonProcess: { pid: 999994, creationFileTime: '134407574736110000', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') },
        guardBackend: 'test',
        acquiredAt: lockAcquiredAt
      }), { mode: 0o600 });
      assert.strictEqual(invokeIpcStatus(dirs, deviceId).data.recoveryDiagnostic, undefined);
      const monBootMismatch = invokeMonitor(dirs);
      assert.strictEqual(monBootMismatch.status, 0);
      assert.strictEqual(monBootMismatch.report.phase, 'PENDING');
      assert.strictEqual(monBootMismatch.report.reason, 'IPC_OWNER_NOT_LIVE');

      // Time baseline mismatch: recoveryContext.startedAt is AFTER diag.recordedAt
      fs.unlinkSync(recLockPath);
      fs.writeFileSync(journalPath, JSON.stringify({
        schemaVersion: 2,
        journalId: 'c'.repeat(32),
        deviceId,
        state: 'FAILED_CLOSED',
        recoveryRequired: true,
        previousInstanceId: residual.instanceId,
        newInstanceId: trustedAttempt,
        previousBootIdentity: prevBoot,
        targetBootIdentity: curBoot,
        daemonProcess: { pid: 999995, creationFileTime: '134407574736110000', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') },
        backupDir: path.join(dirs.backupDir, 'reboot-recovery-r3-b03'),
        recoveryEpoch: 1,
        recoveryNonce: 'd'.repeat(32),
        archivedFiles: [],
        createdAt: new Date(Date.now() + 30_000).toISOString()
      }), { mode: 0o600 });
      assert.strictEqual(invokeIpcStatus(dirs, deviceId).data.recoveryDiagnostic, undefined);
      const monTimeMismatch = invokeMonitor(dirs);
      assert.strictEqual(monTimeMismatch.status, 0);
      assert.strictEqual(monTimeMismatch.report.phase, 'PENDING');
      assert.strictEqual(monTimeMismatch.report.reason, 'IPC_OWNER_NOT_LIVE');

      // D2. Correct trusted Attempt via recovery-journal with valid Boot + Time Baseline -> exact ALERT
      const journalCreatedMs = Date.now() - 5_000;
      fs.writeFileSync(diagPath, JSON.stringify({
        version: 1,
        deviceId,
        state: 'FAIL_CLOSED',
        reason: 'GATEWAY_RECOVERY_DENIED',
        recordedAt: new Date().toISOString(),
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: trustedAttempt,
        previousInstanceId: residual.instanceId
      }), { mode: 0o600 });
      fs.writeFileSync(journalPath, JSON.stringify({
        schemaVersion: 2,
        journalId: 'c'.repeat(32),
        deviceId,
        state: 'FAILED_CLOSED',
        recoveryRequired: true,
        previousInstanceId: residual.instanceId,
        newInstanceId: trustedAttempt,
        previousBootIdentity: prevBoot,
        targetBootIdentity: curBoot,
        daemonProcess: { pid: 999995, creationFileTime: '134407574736110000', parentPid: 1, executablePath: process.execPath, commandLineHash: hashCommandLine('daemon') },
        backupDir: path.join(dirs.backupDir, 'reboot-recovery-r3-b03'),
        recoveryEpoch: 1,
        recoveryNonce: 'd'.repeat(32),
        archivedFiles: [],
        createdAt: new Date(journalCreatedMs).toISOString()
      }), { mode: 0o600 });
      const stJournalMatch = invokeIpcStatus(dirs, deviceId);
      assert.strictEqual(stJournalMatch.data.recoveryDiagnostic?.reason, 'GATEWAY_RECOVERY_DENIED');
      const monJournalMatch = invokeMonitor(dirs);
      assert.strictEqual(monJournalMatch.status, 1);
      assert.strictEqual(monJournalMatch.report.phase, 'ALERT');
      assert.strictEqual(monJournalMatch.report.reason, 'GATEWAY_RECOVERY_DENIED');

      // E. Untrusted/corrupt anchor (corrupt journal) -> no false exact alert
      fs.writeFileSync(journalPath, '{corrupt-journal', { mode: 0o600 });
      const monCorruptJournal = invokeMonitor(dirs);
      assert.strictEqual(monCorruptJournal.status, 0);
      assert.strictEqual(monCorruptJournal.report.phase, 'PENDING');
      assert.strictEqual(monCorruptJournal.report.reason, 'IPC_OWNER_NOT_LIVE');
    } finally {
      cleanupDirsAndSpawned([], dirs.root);
    }
  });

  // 15 (B04). Isolated ACL migration transaction state, immutable pre-mutation audit & fault injection
  if (IS_WINDOWS) {
    await test('R06-B04: migrate-private-dir-acl.ps1 preserves immutable pre-mutation evidence, uses separate final/error files & handles faults', async () => {
      const dirs = createIsolatedDirs('dsu-r06-b04-', { createBackupDir: true });
      try {
        const subInherited = path.join(dirs.backupDir, 'sub-inherited');
        const subProtected = path.join(dirs.backupDir, 'sub-protected');
        fs.mkdirSync(subInherited, { recursive: true });
        assertPrivateDirectory(subProtected, true);
        const fileInherited = path.join(subInherited, 'backup.bin');
        const fileProtected = path.join(subProtected, 'protected.bin');
        fs.writeFileSync(fileInherited, 'inherited-backup-bytes-123');
        fs.writeFileSync(fileProtected, 'protected-backup-bytes-456');
        const shaInherited = sha256File(fileInherited);
        const shaProtected = sha256File(fileProtected);
        const subProtectedSddlBefore = runPs51Command(`(Get-Acl -LiteralPath '${subProtected}').Sddl`).stdout.trim();
        const backupSddlBefore = runPs51Command(`(Get-Acl -LiteralPath '${dirs.backupDir}').Sddl`).stdout.trim();

        // 1. Audit path or sibling pre-mutation/error file already exists -> refuse without overwriting or mutating ACL
        const existingAudit = path.join(dirs.root, 'existing-audit.json');
        fs.writeFileSync(existingAudit, 'do-not-overwrite');
        const resExist = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', existingAudit]);
        assert.notStrictEqual(resExist.status, 0);
        assert.strictEqual(fs.readFileSync(existingAudit, 'utf8'), 'do-not-overwrite');
        assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${dirs.backupDir}').Sddl`).stdout.trim(), backupSddlBefore);

        const existingPreSibling = path.join(dirs.root, 'existing-sibling.pre-mutation.json');
        fs.writeFileSync(existingPreSibling, 'do-not-overwrite-pre');
        const resExistPre = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', path.join(dirs.root, 'existing-sibling.json')]);
        assert.notStrictEqual(resExistPre.status, 0);
        assert.strictEqual(fs.readFileSync(existingPreSibling, 'utf8'), 'do-not-overwrite-pre');
        assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${dirs.backupDir}').Sddl`).stdout.trim(), backupSddlBefore);

        // 2. Audit path not writable / untrusted ACL / Reparse point -> fail before Set-Acl
        const fileParent = path.join(dirs.root, 'not-a-dir');
        fs.writeFileSync(fileParent, 'x');
        const resFileParent = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', path.join(fileParent, 'audit.json')]);
        assert.notStrictEqual(resFileParent.status, 0);
        assert.strictEqual(JSON.parse(resFileParent.stderr.trim()).aclMutated, false);

        const roDir = path.join(dirs.root, 'ro-audit-dir');
        fs.mkdirSync(roDir, { recursive: true });
        runPs51Command(`
          $acl = Get-Acl -LiteralPath '${roDir}'
          $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
          $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::WriteData, [System.Security.AccessControl.AccessControlType]::Deny))
          Set-Acl -LiteralPath '${roDir}' -AclObject $acl
        `);
        const resPreFail = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', path.join(roDir, 'audit.json')]);
        assert.notStrictEqual(resPreFail.status, 0);
        const errPreFail = JSON.parse(resPreFail.stderr.trim());
        assert.strictEqual(errPreFail.aclMutated, false);
        assert.strictEqual(errPreFail.migrated, false);
        assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${dirs.backupDir}').Sddl`).stdout.trim(), backupSddlBefore);

        // Untrusted Users Write ACE on audit destination dir -> refuse before Set-Acl
        const untrustedAuditDir = path.join(dirs.root, 'untrusted-audit-dir');
        assertPrivateDirectory(untrustedAuditDir, true);
        runPs51Command(`
          $acl = Get-Acl -LiteralPath '${untrustedAuditDir}'
          $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
            [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),
            [System.Security.AccessControl.FileSystemRights]::Write,
            [System.Security.AccessControl.AccessControlType]::Allow
          ))
          Set-Acl -LiteralPath '${untrustedAuditDir}' -AclObject $acl
        `);
        const resUntrustedAudit = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', path.join(untrustedAuditDir, 'audit.json')]);
        assert.notStrictEqual(resUntrustedAudit.status, 0);
        assert.strictEqual(JSON.parse(resUntrustedAudit.stderr.trim()).aclMutated, false);
        assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${dirs.backupDir}').Sddl`).stdout.trim(), backupSddlBefore);

        // 3. Audit path is a Reparse Point -> refuse before Set-Acl
        const jTarget = path.join(dirs.root, 'audit-jtarget');
        const jPath = path.join(dirs.root, 'audit-junction');
        assertPrivateDirectory(jTarget, true);
        execFileSync('cmd.exe', ['/c', 'mklink', '/J', jPath, jTarget], { windowsHide: true });
        const resJunction = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', path.join(jPath, 'audit.json')]);
        assert.notStrictEqual(resJunction.status, 0);
        assert.strictEqual(JSON.parse(resJunction.stderr.trim()).aclMutated, false);
        execFileSync('cmd.exe', ['/c', 'rmdir', jPath], { windowsHide: true });

        // 4. Set-Acl fails before mutating -> state=ACL_MUTATION_ATTEMPTED, aclMutated=false, immutable pre-mutation audit + separate error audit
        const failSetAudit = path.join(dirs.root, 'fail-set-acl-audit.json');
        const failSetPreAudit = path.join(dirs.root, 'fail-set-acl-audit.pre-mutation.json');
        const failSetErrAudit = path.join(dirs.root, 'fail-set-acl-audit.error.json');
        const resSetFail = runPs51Command(`
          function Set-Acl { param($LiteralPath, $AclObject) throw 'SIMULATED_SET_ACL_FAILURE' }
          & '${MIGRATE_ACL_PS1}' -LiteralPath '${dirs.backupDir}' -ConfirmMigrate -AuditOutputPath '${failSetAudit}'
          exit $LASTEXITCODE
        `);
        assert.notStrictEqual(resSetFail.status, 0);
        const errSetFail = JSON.parse(resSetFail.stderr.trim());
        assert.strictEqual(errSetFail.state, 'ACL_MUTATION_ATTEMPTED');
        assert.strictEqual(errSetFail.aclMutated, false);
        assert.strictEqual(errSetFail.migrated, false);
        assert.strictEqual(errSetFail.mutationUncertain, false);
        assert.strictEqual(fs.existsSync(failSetAudit), false);
        assert.strictEqual(fs.existsSync(failSetPreAudit), true);
        assert.strictEqual(fs.existsSync(failSetErrAudit), true);
        assert.strictEqual(sha256File(failSetPreAudit), errSetFail.preMutationAuditSha256);
        assert.strictEqual(JSON.parse(fs.readFileSync(failSetPreAudit, 'utf8')).state, 'PRE_MUTATION_AUDIT_PERSISTED');
        assert.strictEqual(JSON.parse(fs.readFileSync(failSetPreAudit, 'utf8')).before.sddl, backupSddlBefore);

        // 5. Set-Acl completes without observable change -> MUTATION_UNCERTAIN, pre-mutation audit immutable
        const uncertainAudit = path.join(dirs.root, 'uncertain-audit.json');
        const uncertainPreAudit = path.join(dirs.root, 'uncertain-audit.pre-mutation.json');
        const resUncertain = runPs51Command(`
          function Set-Acl { param($LiteralPath, $AclObject) }
          & '${MIGRATE_ACL_PS1}' -LiteralPath '${dirs.backupDir}' -ConfirmMigrate -AuditOutputPath '${uncertainAudit}'
          exit $LASTEXITCODE
        `);
        assert.notStrictEqual(resUncertain.status, 0);
        const errUncertain = JSON.parse(resUncertain.stderr.trim());
        assert.strictEqual(errUncertain.state, 'MUTATION_UNCERTAIN');
        assert.strictEqual(errUncertain.mutationUncertain, true);
        assert.strictEqual(errUncertain.operatorReconciliationRequired, true);
        assert.strictEqual(fs.existsSync(uncertainAudit), false);
        assert.strictEqual(sha256File(uncertainPreAudit), errUncertain.preMutationAuditSha256);

        // 6. Set-Acl succeeds, then Validator fails -> state=ACL_MUTATED, aclMutated=true, no blind rollback, immutable pre-mutation audit + error audit
        const dirValFail = createIsolatedDirs('dsu-r06-b04-val-', { createBackupDir: true });
        try {
          const valFailAudit = path.join(dirValFail.root, 'val-fail-audit.json');
          const valFailPreAudit = path.join(dirValFail.root, 'val-fail-audit.pre-mutation.json');
          const valFailErrAudit = path.join(dirValFail.root, 'val-fail-audit.error.json');
          const tmpValPs1 = path.join(dirValFail.root, 'mig-valfail.ps1');
          const patchedVal = fs.readFileSync(MIGRATE_ACL_PS1, 'utf8')
            .replace('$validation = Invoke-OfficialPrivateAclValidator $full', "$validation = @{ exitCode = 1; output = 'SIMULATED_VALIDATOR_FAIL' }");
          fs.writeFileSync(tmpValPs1, patchedVal, 'utf8');
          const resValFail = runPs51(tmpValPs1, ['-LiteralPath', dirValFail.backupDir, '-ConfirmMigrate', '-AuditOutputPath', valFailAudit]);
          assert.notStrictEqual(resValFail.status, 0);
          const errValFail = JSON.parse(resValFail.stderr.trim());
          assert.strictEqual(errValFail.state, 'ACL_MUTATED');
          assert.strictEqual(errValFail.aclMutated, true);
          assert.strictEqual(errValFail.migrated, true);
          assert.strictEqual(errValFail.validatorVerified, false);
          assert.strictEqual(errValFail.operatorReconciliationRequired, true);
          assert.strictEqual(fs.existsSync(valFailAudit), false);
          assert.strictEqual(fs.existsSync(valFailPreAudit), true);
          assert.strictEqual(fs.existsSync(valFailErrAudit), true);
          assert.strictEqual(sha256File(valFailPreAudit), errValFail.preMutationAuditSha256);
          assert.strictEqual(JSON.parse(fs.readFileSync(valFailPreAudit, 'utf8')).state, 'PRE_MUTATION_AUDIT_PERSISTED');
          assert.strictEqual(JSON.parse(fs.readFileSync(valFailErrAudit, 'utf8')).state, 'ACL_MUTATED');
          assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${dirValFail.backupDir}').AreAccessRulesProtected`).stdout.trim(), 'True', 'Must NOT blindly rollback hardened ACL');
        } finally {
          cleanupDirsAndSpawned([], dirValFail.root);
        }

        // 7A (R3-02 Test A + D). Final Audit starts writing partial bytes then fails -> no final file, no leftover stage file, pre-mutation bytes & SHA-256 untouched
        const dirPartFail = createIsolatedDirs('dsu-r06-b04-part-', { createBackupDir: true });
        try {
          const partAudit = path.join(dirPartFail.root, 'part-fail-audit.json');
          const partPreAudit = path.join(dirPartFail.root, 'part-fail-audit.pre-mutation.json');
          const partErrAudit = path.join(dirPartFail.root, 'part-fail-audit.error.json');
          fs.copyFileSync(IPC_ACL_PS1, path.join(dirPartFail.root, 'ipc-private-acl.ps1'));
          const tmpPartPs1 = path.join(dirPartFail.root, 'mig-partfail.ps1');
          const snapHook = "if ($AuditRole -eq 'PreMutation') { [IO.File]::WriteAllBytes(($TargetPath + '.observed-sha'), [System.Text.Encoding]::UTF8.GetBytes((Get-BytesSha256Hex ([IO.File]::ReadAllBytes($TargetPath))))) }";
          let patchedPart = fs.readFileSync(MIGRATE_ACL_PS1, 'utf8')
            .replace('$Stream.Write($Bytes, 0, $Bytes.Length)', "if ($AuditRole -eq 'Final') { $Stream.Write($Bytes, 0, [Math]::Min(32, $Bytes.Length)); $Stream.Flush($true); throw 'SIMULATED_PARTIAL_FINAL_AUDIT_WRITE' }\n    $Stream.Write($Bytes, 0, $Bytes.Length)")
            .replace('return [ordered]@{\n        path = $TargetPath', `if ($AuditRole -eq 'PreMutation') {\n        [IO.File]::Copy($TargetPath, ($TargetPath + '.snap'))\n    }\n    return [ordered]@{\n        path = $TargetPath`);
          if (!patchedPart.includes('.snap')) {
            patchedPart = patchedPart.replace("    return [ordered]@{\r\n        path = $TargetPath", `    if ($AuditRole -eq 'PreMutation') {\r\n        [IO.File]::Copy($TargetPath, ($TargetPath + '.snap'))\r\n    }\r\n    return [ordered]@{\r\n        path = $TargetPath`);
          }
          fs.writeFileSync(tmpPartPs1, patchedPart, 'utf8');
          const resPartFail = runPs51(tmpPartPs1, ['-LiteralPath', dirPartFail.backupDir, '-ConfirmMigrate', '-AuditOutputPath', partAudit]);
          assert.notStrictEqual(resPartFail.status, 0);
          const errPartFail = JSON.parse(resPartFail.stderr.trim());
          assert.strictEqual(errPartFail.state, 'VALIDATOR_VERIFIED');
          assert.strictEqual(errPartFail.aclMutated, true);
          assert.strictEqual(errPartFail.migrated, true);
          assert.strictEqual(errPartFail.validatorVerified, true);
          assert.strictEqual(errPartFail.auditCommitted, false);
          assert.strictEqual(errPartFail.operatorReconciliationRequired, true);
          assert.strictEqual(fs.existsSync(partAudit), false, 'Partial final audit must never be committed');
          assert.strictEqual(fs.readdirSync(dirPartFail.root).some(n => n.startsWith('.tmp-audit-')), false, 'Partial staging file must be cleaned up');
          assert.strictEqual(fs.existsSync(partErrAudit), true);
          assert.strictEqual(Buffer.compare(fs.readFileSync(partPreAudit), fs.readFileSync(partPreAudit + '.snap')), 0);
          assert.strictEqual(sha256File(partPreAudit), sha256File(partPreAudit + '.snap'));
          assert.strictEqual(sha256File(partPreAudit), errPartFail.preMutationAuditSha256);
          assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${dirPartFail.backupDir}').AreAccessRulesProtected`).stdout.trim(), 'True');
          void snapHook;
        } finally {
          cleanupDirsAndSpawned([], dirPartFail.root);
        }

        // 7B (R3-02 Test B + D). Final Audit cannot be created or committed (already exists concurrently before commit) -> refuses overwrite, pre-mutation bytes & SHA-256 unchanged
        const dirCommitFail = createIsolatedDirs('dsu-r06-b04-comm-', { createBackupDir: true });
        try {
          const commAudit = path.join(dirCommitFail.root, 'comm-fail-audit.json');
          const commPreAudit = path.join(dirCommitFail.root, 'comm-fail-audit.pre-mutation.json');
          const commErrAudit = path.join(dirCommitFail.root, 'comm-fail-audit.error.json');
          fs.copyFileSync(IPC_ACL_PS1, path.join(dirCommitFail.root, 'ipc-private-acl.ps1'));
          const tmpCommPs1 = path.join(dirCommitFail.root, 'mig-commfail.ps1');
          let patchedComm = fs.readFileSync(MIGRATE_ACL_PS1, 'utf8')
            .replace('[IO.File]::Move($StagePath, $TargetPath)', "if ($AuditRole -eq 'Final') { [IO.File]::WriteAllText($TargetPath, 'existing-final-sentinel') }\n    [IO.File]::Move($StagePath, $TargetPath)");
          if (!patchedComm.includes('existing-final-sentinel')) {
            throw new Error('Failed to instrument Commit-ImmutableAuditStageFile');
          }
          patchedComm = patchedComm
            .replace("    return [ordered]@{\r\n        path = $TargetPath", "    if ($AuditRole -eq 'PreMutation') { [IO.File]::Copy($TargetPath, ($TargetPath + '.snap')) }\r\n    return [ordered]@{\r\n        path = $TargetPath")
            .replace("    return [ordered]@{\n        path = $TargetPath", "    if ($AuditRole -eq 'PreMutation') { [IO.File]::Copy($TargetPath, ($TargetPath + '.snap')) }\n    return [ordered]@{\n        path = $TargetPath");
          fs.writeFileSync(tmpCommPs1, patchedComm, 'utf8');
          const resCommFail = runPs51(tmpCommPs1, ['-LiteralPath', dirCommitFail.backupDir, '-ConfirmMigrate', '-AuditOutputPath', commAudit]);
          assert.notStrictEqual(resCommFail.status, 0);
          const errCommFail = JSON.parse(resCommFail.stderr.trim());
          assert.strictEqual(errCommFail.state, 'VALIDATOR_VERIFIED');
          assert.strictEqual(errCommFail.aclMutated, true);
          assert.strictEqual(errCommFail.validatorVerified, true);
          assert.strictEqual(errCommFail.auditCommitted, false);
          assert.strictEqual(errCommFail.operatorReconciliationRequired, true);
          assert.strictEqual(fs.readFileSync(commAudit, 'utf8'), 'existing-final-sentinel', 'Commit failure must never overwrite existing target');
          assert.strictEqual(fs.existsSync(commErrAudit), true);
          assert.strictEqual(Buffer.compare(fs.readFileSync(commPreAudit), fs.readFileSync(commPreAudit + '.snap')), 0);
          assert.strictEqual(sha256File(commPreAudit), errCommFail.preMutationAuditSha256);
        } finally {
          cleanupDirsAndSpawned([], dirCommitFail.root);
        }

        // 7C (R3-02 Test C + D). Error Audit cannot be written -> reports errorAuditWriteError, preserves pre-mutation bytes & SHA-256 unchanged
        const dirErrFail = createIsolatedDirs('dsu-r06-b04-err-', { createBackupDir: true });
        try {
          const errFailAudit = path.join(dirErrFail.root, 'err-fail-audit.json');
          const errFailPreAudit = path.join(dirErrFail.root, 'err-fail-audit.pre-mutation.json');
          const errFailErrAudit = path.join(dirErrFail.root, 'err-fail-audit.error.json');
          fs.copyFileSync(IPC_ACL_PS1, path.join(dirErrFail.root, 'ipc-private-acl.ps1'));
          const tmpErrPs1 = path.join(dirErrFail.root, 'mig-errfail.ps1');
          let patchedErr = fs.readFileSync(MIGRATE_ACL_PS1, 'utf8')
            .replace('$Stream.Write($Bytes, 0, $Bytes.Length)', "if ($AuditRole -eq 'Final') { throw 'SIMULATED_FINAL_WRITE_FAIL' }\n    if ($AuditRole -eq 'Error') { throw 'SIMULATED_ERROR_AUDIT_WRITE_FAIL' }\n    $Stream.Write($Bytes, 0, $Bytes.Length)")
            .replace("    return [ordered]@{\r\n        path = $TargetPath", "    if ($AuditRole -eq 'PreMutation') { [IO.File]::Copy($TargetPath, ($TargetPath + '.snap')) }\r\n    return [ordered]@{\r\n        path = $TargetPath")
            .replace("    return [ordered]@{\n        path = $TargetPath", "    if ($AuditRole -eq 'PreMutation') { [IO.File]::Copy($TargetPath, ($TargetPath + '.snap')) }\n    return [ordered]@{\n        path = $TargetPath");
          fs.writeFileSync(tmpErrPs1, patchedErr, 'utf8');
          const resErrFail = runPs51(tmpErrPs1, ['-LiteralPath', dirErrFail.backupDir, '-ConfirmMigrate', '-AuditOutputPath', errFailAudit]);
          assert.notStrictEqual(resErrFail.status, 0);
          const errErrFail = JSON.parse(resErrFail.stderr.trim());
          assert.strictEqual(errErrFail.state, 'VALIDATOR_VERIFIED');
          assert.strictEqual(errErrFail.aclMutated, true);
          assert.strictEqual(errErrFail.validatorVerified, true);
          assert.strictEqual(errErrFail.auditCommitted, false);
          assert.strictEqual(errErrFail.operatorReconciliationRequired, true);
          assert.ok(String(errErrFail.errorAuditWriteError || '').includes('SIMULATED_ERROR_AUDIT_WRITE_FAIL'));
          assert.strictEqual(fs.existsSync(errFailAudit), false);
          assert.strictEqual(fs.existsSync(errFailErrAudit), false);
          assert.strictEqual(Buffer.compare(fs.readFileSync(errFailPreAudit), fs.readFileSync(errFailPreAudit + '.snap')), 0);
          assert.strictEqual(sha256File(errFailPreAudit), errErrFail.preMutationAuditSha256);
          assert.strictEqual(JSON.parse(fs.readFileSync(errFailPreAudit, 'utf8')).state, 'PRE_MUTATION_AUDIT_PERSISTED');
        } finally {
          cleanupDirsAndSpawned([], dirErrFail.root);
        }

        // 8, 9, 10 (R3-02 Test E). Clean migration + Idempotency + Subdir/File integrity + Real ACL parity
        const cleanAudit = path.join(dirs.root, 'clean-audit.json');
        const cleanPreAudit = path.join(dirs.root, 'clean-audit.pre-mutation.json');
        const cleanErrAudit = path.join(dirs.root, 'clean-audit.error.json');
        const resClean = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', cleanAudit]);
        assert.strictEqual(resClean.status, 0, resClean.stderr);
        const audit1 = JSON.parse(resClean.stdout.trim());
        assert.strictEqual(audit1.state, 'AUDIT_COMMITTED');
        assert.deepStrictEqual(audit1.stateHistory, ['PRECHECK_VERIFIED', 'PRE_MUTATION_AUDIT_PERSISTED', 'ACL_MUTATION_ATTEMPTED', 'ACL_MUTATED', 'VALIDATOR_VERIFIED', 'AUDIT_COMMITTED']);
        assert.strictEqual(audit1.aclMutated, true);
        assert.strictEqual(audit1.migrated, true);
        assert.strictEqual(audit1.validatorVerified, true);
        assert.strictEqual(audit1.auditCommitted, true);
        assert.strictEqual(audit1.operatorReconciliationRequired, false);
        assert.strictEqual(audit1.childDataPreserved, true);
        assert.strictEqual(fs.existsSync(cleanErrAudit), false);
        assert.strictEqual(sha256File(cleanPreAudit), audit1.preMutationAuditSha256);
        assert.strictEqual(JSON.parse(fs.readFileSync(cleanPreAudit, 'utf8')).state, 'PRE_MUTATION_AUDIT_PERSISTED');
        assert.strictEqual(JSON.parse(fs.readFileSync(cleanAudit, 'utf8')).state, 'AUDIT_COMMITTED');
        assert.strictEqual(sha256File(fileInherited), shaInherited);
        assert.strictEqual(sha256File(fileProtected), shaProtected);
        const subProtectedSddlAfter = runPs51Command(`(Get-Acl -LiteralPath '${subProtected}').Sddl`).stdout.trim();
        assert.strictEqual(subProtectedSddlAfter.replace('D:PAI(', 'D:P('), subProtectedSddlBefore.replace('D:PAI(', 'D:P('), 'Protected subdir owner and explicit ACEs must remain untouched');
        assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${subProtected}').AreAccessRulesProtected`).stdout.trim(), 'True');
        assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${subInherited}').AreAccessRulesProtected`).stdout.trim(), 'False');
        assert.strictEqual(runPs51Command(`(Get-Acl -LiteralPath '${dirs.backupDir}').Sddl`).stdout.trim(), audit1.after.sddl);

        // Idempotent second run on already-protected dir
        const idempAudit = path.join(dirs.root, 'idemp-audit.json');
        const idempPreAudit = path.join(dirs.root, 'idemp-audit.pre-mutation.json');
        const idempErrAudit = path.join(dirs.root, 'idemp-audit.error.json');
        const resIdemp = runPs51(MIGRATE_ACL_PS1, ['-LiteralPath', dirs.backupDir, '-ConfirmMigrate', '-AuditOutputPath', idempAudit]);
        assert.strictEqual(resIdemp.status, 0, resIdemp.stderr);
        const audit2 = JSON.parse(resIdemp.stdout.trim());
        assert.strictEqual(audit2.state, 'AUDIT_COMMITTED');
        assert.strictEqual(audit2.alreadyProtected, true);
        assert.strictEqual(audit2.aclMutated, false);
        assert.strictEqual(audit2.migrated, false);
        assert.strictEqual(audit2.validatorVerified, true);
        assert.strictEqual(audit2.auditCommitted, true);
        assert.strictEqual(audit2.operatorReconciliationRequired, false);
        assert.strictEqual(fs.existsSync(idempErrAudit), false);
        assert.strictEqual(sha256File(idempPreAudit), audit2.preMutationAuditSha256);
        assert.strictEqual(JSON.parse(fs.readFileSync(idempPreAudit, 'utf8')).state, 'PRE_MUTATION_AUDIT_PERSISTED');
      } finally {
        // Restore write permission on roDir before cleanup
        const roDir = path.join(dirs.root, 'ro-audit-dir');
        if (fs.existsSync(roDir)) {
          runPs51Command(`
            $acl = Get-Acl -LiteralPath '${roDir}'
            foreach ($r in @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))) {
              if ($r.AccessControlType -eq 'Deny') { [void]$acl.RemoveAccessRuleSpecific($r) }
            }
            Set-Acl -LiteralPath '${roDir}' -AclObject $acl
          `);
        }
        cleanupDirsAndSpawned([], dirs.root);
      }
    });
  }

  return { passed, failed };
}

if (require.main === module) {
  runR06RecoveryDeploymentPreflightTests().then(res => {
    console.log('R06 Recovery & Deployment Preflight Tests:', JSON.stringify(res));
    process.exit(res.failed > 0 ? 1 : 0);
  });
}
