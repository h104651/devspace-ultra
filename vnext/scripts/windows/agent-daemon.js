const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const crypto = require('crypto');

const { resolveConfiguration, loadDotEnvFile } = require('./service-config');
const { assertPrivateDirectory, atomicJson, readBoundedJson, mailboxPath } = require('./ipc-security');
const { createSessionRecoveryBudget } = require('./session-recovery-budget');
const { computeBootEpochFingerprint, hashCommandLine } = require('./windows-boot-identity');
const {
  resolveServiceDirectories,
  assertSafeLockDirectory,
  assertRecoveryOwnership,
  acquireStartupOwnership,
  renewRecoveryPreflight,
  commitRecoveryJournal,
  failCloseRecoveryJournal
} = require('./recovery-transaction');
const { startWindowsShutdownWatcher } = require('./shutdown-watcher');

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function constantTimeTokenMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function loadSharedExitHelpers(releaseDir) {
  const helperPath = path.join(releaseDir, 'dist', 'local-agent', 'service-exit-codes.js');
  if (!fs.existsSync(helperPath)) {
    throw new Error(`Compiled service helper missing at '${helperPath}'. Run 'npm run build' in '${releaseDir}'.`);
  }
  return require(helperPath);
}

function createLogWriter(logDir, maxLogBytes, maxLogFiles, redactFn) {
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'agent-daemon.log');

  function rotateIfNeeded(nextBytes) {
    try {
      if (!fs.existsSync(logFile)) return;
      const st = fs.statSync(logFile);
      if (st.size + nextBytes < maxLogBytes) return;

      const oldest = `${logFile}.${maxLogFiles}`;
      if (fs.existsSync(oldest)) {
        fs.unlinkSync(oldest);
      }
      for (let i = maxLogFiles - 1; i >= 1; i--) {
        const src = `${logFile}.${i}`;
        const dst = `${logFile}.${i + 1}`;
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
      fs.renameSync(logFile, `${logFile}.1`);
    } catch {
      // Do not crash daemon due to rotation error
    }
  }

  function appendRaw(text) {
    const clean = redactFn(text);
    rotateIfNeeded(Buffer.byteLength(clean, 'utf8'));
    fs.appendFileSync(logFile, clean, 'utf8');
  }

  function log(msg) {
    const timestamp = new Date().toISOString();
    appendRaw(`[${timestamp}] ${msg}\n`);
  }

  return { logFile, log, appendRaw };
}

function buildIpcEndpoint(controlDir, deviceId) {
  const userName = (process.env.USERNAME || process.env.USER || os.userInfo().username || 'user').toLowerCase();
  const userHash = crypto.createHash('sha256').update(userName).digest('hex').slice(0, 12);
  const deviceHash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');

  if (process.platform === 'win32') {
    return {
      deviceHash,
      endpoint: `\\\\.\\pipe\\devspace-ultra-daemon-${userHash}-${deviceHash.slice(0, 16)}`
    };
  }
  return {
    deviceHash,
    endpoint: path.join(controlDir, `${userHash}-${deviceHash.slice(0, 16)}.sock`)
  };
}

/**
 * POSIX-only identity helper so cross-platform unit/integration tests on Linux CI
 * exercise the exact same ownership schema without weakening win32 enforcement.
 */
function createPosixFallbackOptions() {
  const startTimeUtc = '2026-01-01T00:00:00.0000000Z';
  const bootId = fs.existsSync('/proc/sys/kernel/random/boot_id')
    ? fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    : 'posix-boot';
  const recordNum = (parseInt(crypto.createHash('sha256').update(bootId).digest('hex').slice(0, 8), 16) % 1000000) + 100;
  const bootIdentity = {
    schemaVersion: 1,
    platform: 'win32',
    arch: process.arch,
    kernelBootRecordId: recordNum,
    kernelStartTimeUtc: startTimeUtc,
    kernelBootMode: 0,
    kernelBootTypeRecordId: recordNum + 1,
    kernelBootType: 0,
    eventLogStartRecordId: Math.max(1, recordNum - 1),
    prefetchBootId: null,
    bootEpochFingerprint: ''
  };
  bootIdentity.bootEpochFingerprint = computeBootEpochFingerprint(bootIdentity);

  function readProcStatStart(pid) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen < 0) return null;
      const fields = stat.slice(rparen + 2).trim().split(/\s+/);
      const startTicks = fields[19];
      if (!startTicks || !/^\d+$/.test(startTicks)) return null;
      return `13440000000${startTicks.padStart(7, '0')}`.slice(0, 18);
    } catch {
      return null;
    }
  }

  return {
    bootProbe: () => bootIdentity,
    checkPriorAnchorContinuity: () => ({ ok: true }),
    selfProcessProbe: () => {
      const ft = readProcStatStart(process.pid) || '134400000000000001';
      return {
        pid: process.pid,
        creationFileTime: ft,
        parentPid: process.ppid,
        executablePath: process.execPath,
        commandLineHash: hashCommandLine(process.argv.join(' '))
      };
    },
    processProbe: (pid) => {
      if (!isProcessAlive(pid)) return { status: 'ABSENT' };
      const ft = readProcStatStart(pid) || '134400000000000001';
      return {
        status: 'FOUND',
        pid,
        creationFileTime: ft,
        parentPid: 1,
        executablePath: process.execPath,
        commandLineHash: hashCommandLine('')
      };
    }
  };
}

async function runDaemon(overrides = {}) {
  const cfg = resolveConfiguration();
  const helpers = loadSharedExitHelpers(cfg.releaseDir);
  const {
    AGENT_EXIT_CODES,
    NON_RETRYABLE_EXIT_CODES,
    classifyAgentExitCode,
    buildSanitizedAgentEnv,
    redactSensitiveLogLine
  } = helpers;

  const logger = createLogWriter(cfg.logDir, cfg.maxLogBytes, cfg.maxLogFiles, redactSensitiveLogLine);
  const fileEnv = loadDotEnvFile(cfg.envPath, cfg.releaseDir);
  const sanitized = buildSanitizedAgentEnv(process.env, fileEnv);
  const childEnv = {
    ...sanitized.env,
    DEVSPACE_RELEASE_DIR: cfg.releaseDir,
    DEVSPACE_CONFIG_DIR: cfg.configDir,
    DEVSPACE_ENV_FILE: cfg.envPath,
    DEVSPACE_LOG_DIR: cfg.logDir,
    DEVSPACE_SHUTDOWN_TIMEOUT_MS: String(cfg.shutdownTimeoutMs)
  };

  const deviceId = (childEnv.AGENT_ID || '').trim();
  const agentName = (childEnv.AGENT_NAME || '').trim();
  const gatewayUrl = (childEnv.GATEWAY_URL || 'ws://localhost:4000/ws/agent').trim();
  const { controlDir, lockDir, backupRoot } = resolveServiceDirectories({
    processEnv: process.env,
    fileEnv
  });

  try {
    assertPrivateDirectory(controlDir, true);
    assertSafeLockDirectory(lockDir);
  } catch {
    logger.log('[DAEMON][FAIL_CLOSED] IPC_ACL_INVALID: private control or lock directory not verified.');
    process.exit(0);
  }

  logger.log('=== DevSpace Ultra Local Agent Daemon Starting ===');
  logger.log(`Release Directory  : ${cfg.releaseDir}`);
  logger.log(`Config Directory   : ${cfg.configDir}`);
  logger.log(`Log Directory      : ${cfg.logDir}`);
  logger.log(`Device ID          : ${deviceId || '<MISSING>'}`);
  logger.log(`Device Name        : ${agentName || `Local-Agent-${os.hostname()} (default)`}`);
  if (sanitized.strippedSensitiveKeys.length > 0) {
    logger.log(`[SECURITY] Stripped unnecessary sensitive env keys from agent env: ${sanitized.strippedSensitiveKeys.join(', ')}`);
  }

  if (!deviceId || !childEnv.AGENT_TOKEN) {
    logger.log(`[DAEMON][FAIL_CLOSED] Missing AGENT_ID or AGENT_TOKEN in '${cfg.envPath}'. Exiting with 0 to prevent Task Scheduler restart loop.`);
    process.exit(0);
  }

  const entryScript = path.join(cfg.releaseDir, 'dist', 'cli', 'agent-cli.js');
  if (!fs.existsSync(entryScript)) {
    logger.log(`[DAEMON][FAIL_CLOSED] Compiled entry script missing: '${entryScript}'. Exiting with 0.`);
    process.exit(0);
  }

  const { deviceHash, endpoint: socketEndpoint } = buildIpcEndpoint(controlDir, deviceId);
  const instanceId = crypto.randomBytes(16).toString('hex');
  const ipcTransport = process.platform === 'win32' ? 'mailbox' : 'socket';
  const ipcEndpoint = ipcTransport === 'mailbox' ? mailboxPath(controlDir, deviceHash, instanceId) : socketEndpoint;
  const lockPath = path.join(lockDir, `${deviceHash}.lock`);
  const controlPath = path.join(controlDir, `${deviceHash}.control.json`);
  const healthPath = path.join(controlDir, `${deviceHash}.health.json`);

  const probeOptions = (process.platform === 'win32' || overrides.bootProbe)
    ? overrides
    : { ...createPosixFallbackOptions(), ...overrides };

  const ownership = await acquireStartupOwnership({
    controlDir,
    lockDir,
    backupRoot,
    releaseDir: cfg.releaseDir,
    deviceId,
    deviceHash,
    instanceId,
    gatewayUrl,
    agentToken: childEnv.AGENT_TOKEN,
    ipcSocketEndpoint: ipcTransport === 'socket' ? ipcEndpoint : undefined,
    logger
  }, { ...probeOptions, skipInitialDirPrecheck: true });

  if (!ownership.ok) {
    const isLockConflict = /CONFLICT|RESIDUAL|LEGACY|SAME_BOOT|CORRUPT|REGRESSION|MISSING|CLEARED|UNKNOWN_RESIDUAL|MAILBOX|ALIVE|INDETERMINATE|PRIOR_STOP|PRIOR_DAEMON|UNVERIFIED|ORPHAN|LIFECYCLE_GUARD/.test(ownership.reason);
    logger.log(`[DAEMON][FAIL_CLOSED]${isLockConflict ? ' LOCK_CONFLICT:' : ''} ${ownership.reason}. Operator audit required.`);
    process.exit(0);
  }

  const ownerPath = ownership.ownerPath;
  let ownerRecord = ownership.ownerRecord;
  let ownerRecordObj = ownership.ownerRecordObj;
  const bootIdentity = ownership.bootIdentity;
  const selfProcess = ownership.selfProcess;
  const lifecycleGuard = ownership.lifecycleGuard;
  let recoverySession = ownership.mode === 'RECOVERY' ? ownership : null;
  let recoveryCommitted = ownership.mode !== 'RECOVERY';
  let exiting = false;

  if (ownership.priorCleanShutdown) {
    logger.log(`[DAEMON][CLEAN_START] Verified prior clean shutdown (${ownership.priorCleanShutdown.mode}, instance=${ownership.priorCleanShutdown.instanceId}, reason=${ownership.priorCleanShutdown.reason}).`);
  }
  if (recoverySession) {
    logger.log(`[DAEMON][RECOVERY] Cross-boot recovery authorized (epoch=${recoverySession.recoveryAuthorization.recoveryEpoch}, backupDir=${recoverySession.backupDir}).`);
  }

  if (ipcTransport === 'mailbox') {
    try { assertPrivateDirectory(ipcEndpoint, true); } catch {
      if (recoverySession && !recoveryCommitted) {
        failCloseRecoveryJournal({ ...recoverySession, controlDir, deviceHash, deviceId }, 'IPC_ACL_INVALID_MAILBOX');
      }
      logger.log('[DAEMON][FAIL_CLOSED] IPC_ACL_INVALID: private mailbox not verified; owner retained for audit.');
      try { await lifecycleGuard?.releaseAsync?.(); } catch {}
      process.exit(0);
    }
  }

  const ipcSecret = crypto.randomBytes(32).toString('hex');
  const daemonStartedAt = Date.now();
  let activeChild = null;
  let activeAgentPid = null;
  let activeWorkerCreationFileTime = null;
  let activeWorkerNonce = null;
  let isTerminating = false;
  let consecutiveRapidExits = 0;
  let restartTimer = null;
  let lastExitClassification = null;
  let ipcServer = null;
  let ownsIpcEndpoint = false;
  let shutdownPromise = null;
  let mailboxTimer = null;
  let mailboxBusy = false;
  let connectionState = 'UNKNOWN';
  let lastAckAt = null;
  let lastAckTick = null;
  let shutdownWatcherHandle = null;

  function gatewayConnection() {
    const ageMs = lastAckTick === null ? null : Math.max(0, Math.round(performance.now() - lastAckTick));
    const recentAck = connectionState === 'HEARTBEAT_ACK' && ageMs !== null && ageMs <= 45_000;
    return { state: connectionState, lastAckAt, ageMs, recentAck };
  }

  // Diagnostic only: this record is never used to authorize a restart or a task.
  // Only the exclusive daemon owner can publish it. Do not include tokens, IPC secrets or logs.
  function writeHealth(phase, reason, exitCode = null, extraFields = undefined) {
    try {
      if (fs.readFileSync(ownerPath, 'utf8') !== ownerRecord) return;
      atomicJson(healthPath, {
        version: 1, deviceId, instanceId, daemonPid: process.pid,
        workerPid: activeAgentPid, phase, reason, exitCode,
        recordedAt: new Date().toISOString(),
        ...(extraFields || {})
      });
    } catch {
      try { logger.log('[DAEMON][HEALTH_WRITE_FAILED] Unable to persist diagnostic state.'); } catch {}
    }
  }

  if (lifecycleGuard && typeof lifecycleGuard.onLost === 'function') {
    lifecycleGuard.onLost(() => {
      if (!exiting && !isTerminating) {
        failClosed('LIFECYCLE_GUARD_LOST');
      }
    });
  }

  writeHealth('STARTING', recoverySession ? 'RECOVERY_DAEMON_INITIALIZING' : 'DAEMON_INITIALIZING');

  function assertControlPublishAuthorized() {
    if (lifecycleGuard && typeof lifecycleGuard.isHeld === 'function' && !lifecycleGuard.isHeld()) {
      throw new Error('LIFECYCLE_GUARD_LOST');
    }
    const ownerStat = fs.lstatSync(ownerPath);
    if (!ownerStat.isFile() || ownerStat.isSymbolicLink()) {
      throw new Error('IPC_FILE_INVALID: owner record is not a regular file');
    }
    if (fs.readFileSync(ownerPath, 'utf8') !== ownerRecord) {
      throw new Error('IPC owner record changed');
    }
  }

  function formatSanitizedControlPublishError(err) {
    if (!err) return 'UNKNOWN';
    const parts = [];
    if (typeof err.code === 'string' && err.code) parts.push(`code=${err.code}`);
    if (typeof err.errno === 'number') parts.push(`errno=${err.errno}`);
    if (typeof err.syscall === 'string' && err.syscall) parts.push(`syscall=${err.syscall}`);
    if (parts.length > 0) return parts.join(' ');
    const msg = typeof err.message === 'string' ? err.message : '';
    if (/^(LIFECYCLE_GUARD_LOST|IPC_FILE_INVALID|IPC_RETRY_GUARD_REQUIRED|IPC owner record changed)/.test(msg)) {
      return msg.split(':')[0];
    }
    return 'ERROR';
  }

  function writeControlFile() {
    const payload = {
      schemaVersion: 2,
      daemonPid: process.pid,
      daemonCreationFileTime: selfProcess.creationFileTime,
      agentPid: activeAgentPid,
      workerCreationFileTime: activeWorkerCreationFileTime,
      deviceId,
      user: process.env.USERNAME || process.env.USER || os.userInfo().username,
      ipcEndpoint,
      ipcTransport,
      instanceId,
      ipcSecret,
      releaseDir: cfg.releaseDir,
      configDir: cfg.configDir,
      lockPath,
      bootEpochFingerprint: bootIdentity.bootEpochFingerprint,
      startedAt: daemonStartedAt
    };
    assertControlPublishAuthorized();
    atomicJson(controlPath, payload, {
      windowsRenameRetry: true,
      beforeRenameAttempt: assertControlPublishAuthorized
    });
  }

  function updateOwnerWorkerProcess(workerProc) {
    assertControlPublishAuthorized();
    const nextOwnerObj = {
      ...ownerRecordObj,
      workerProcess: workerProc
    };
    atomicJson(ownerPath, nextOwnerObj, {
      windowsRenameRetry: true,
      beforeRenameAttempt: assertControlPublishAuthorized
    });
    const verifiedOwnerRaw = fs.readFileSync(ownerPath, 'utf8');
    if (verifiedOwnerRaw !== JSON.stringify(nextOwnerObj)) {
      throw new Error('IPC owner record changed');
    }
    ownerRecord = verifiedOwnerRaw;
    ownerRecordObj = nextOwnerObj;
  }

  function removeOwnControlFile() {
    // A second daemon cannot publish or remove another instance's control record.
    try {
      if (fs.readFileSync(ownerPath, 'utf8') !== ownerRecord) return;
      if (fs.existsSync(controlPath)) {
        const cur = readBoundedJson(controlPath, 65536);
        if (cur.daemonPid !== process.pid || cur.instanceId !== instanceId || cur.ipcSecret !== ipcSecret) return;
        fs.unlinkSync(controlPath);
      }
      if (ownsIpcEndpoint && ipcTransport === 'socket' && fs.existsSync(ipcEndpoint)) {
        try { fs.unlinkSync(ipcEndpoint); } catch {}
      }
      fs.unlinkSync(ownerPath);
      // Mailbox responses must remain readable after exit. The shutdown client removes
      // its own response and may remove the empty per-launch directory.
    } catch { /* Preserve unreconciled owner/control state for operator audit. */ }
  }

  function stopShutdownWatcher() {
    if (shutdownWatcherHandle) {
      try { shutdownWatcherHandle.stop(); } catch {}
      shutdownWatcherHandle = null;
    }
  }

  function tryCleanOwnEmptyMailbox() {
    if (ipcTransport !== 'mailbox' || !fs.existsSync(ipcEndpoint)) return true;
    try {
      if (fs.readFileSync(ownerPath, 'utf8') !== ownerRecord) return false;
      assertPrivateDirectory(ipcEndpoint, false);
      const entries = fs.readdirSync(ipcEndpoint);
      if (entries.length > 0) return false;
      fs.rmdirSync(ipcEndpoint);
      return !fs.existsSync(ipcEndpoint);
    } catch {
      return false;
    }
  }

  function cleanupAndExit(exitCode = 0, phase = 'STOPPED', reason = 'OPERATOR_STOP', workerExitCode = null, stopMeta = {}) {
    if (exiting) return;
    exiting = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (mailboxTimer) { clearInterval(mailboxTimer); mailboxTimer = null; }
    stopShutdownWatcher();
    if (phase === 'STOPPED' && fs.existsSync(lockPath)) { phase = 'STOPPED_UNCLEAN'; reason = 'LOCK_RETAINED'; }
    if (phase === 'STOPPED' && activeAgentPid !== null) { phase = 'STOPPED_UNCLEAN'; reason = 'WORKER_STILL_RECORDED'; }
    if (recoverySession && !recoveryCommitted) {
      failCloseRecoveryJournal({
        ...recoverySession,
        controlDir,
        deviceHash,
        deviceId
      }, reason);
      if (phase === 'STOPPED') {
        phase = 'STOPPED_UNCLEAN';
        reason = 'RECOVERY_NOT_COMMITTED';
      }
    }
    if (phase === 'STOPPED' && lifecycleGuard && typeof lifecycleGuard.isHeld === 'function' && !lifecycleGuard.isHeld()) {
      phase = 'STOPPED_UNCLEAN';
      reason = 'LIFECYCLE_GUARD_LOST';
    }

    let healthExtra;
    if (phase === 'STOPPED') {
      let mailboxCleaned = ipcTransport !== 'mailbox';
      if (ipcTransport === 'mailbox' && !stopMeta.preserveMailboxForResponse) {
        mailboxCleaned = tryCleanOwnEmptyMailbox();
      }
      const trigger = ['IPC_SHUTDOWN', 'OS_WM_ENDSESSION', 'SIGNAL_STOP'].includes(stopMeta.trigger)
        ? stopMeta.trigger
        : 'IPC_SHUTDOWN';
      healthExtra = {
        cleanShutdown: {
          schemaVersion: 2,
          verified: true,
          trigger,
          bootEpochFingerprint: bootIdentity.bootEpochFingerprint,
          daemonPid: process.pid,
          daemonCreationFileTime: selfProcess.creationFileTime,
          workerExitCode: workerExitCode ?? 0,
          lockReleased: true,
          mailboxCleaned,
          ipcEndpointName: ipcTransport === 'mailbox' ? path.basename(ipcEndpoint) : null,
          stoppedAt: new Date().toISOString()
        }
      };
    }

    writeHealth(phase, reason, workerExitCode, healthExtra);
    removeOwnControlFile();
    if (ipcServer) {
      try { ipcServer.close(); } catch {}
      ipcServer = null;
    }
    const finishExit = () => process.exit(exitCode);
    if (lifecycleGuard && typeof lifecycleGuard.releaseAsync === 'function') {
      const safetyTimer = setTimeout(finishExit, 1500);
      safetyTimer.unref();
      void lifecycleGuard.releaseAsync().finally(() => {
        clearTimeout(safetyTimer);
        finishExit();
      });
      return;
    }
    finishExit();
  }

  function initiateGracefulShutdown(reason, requestedTimeoutMs) {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = new Promise((resolve) => {
      if (isTerminating && !activeChild) {
        resolve({ ok: true, clean: true, exitCode: AGENT_EXIT_CODES.CLEAN, exitReason: 'ALREADY_STOPPING', lockRetained: fs.existsSync(lockPath) });
        return;
      }
      isTerminating = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }

      const timeoutMs = Math.min(30000, Math.max(500, Number(requestedTimeoutMs) || cfg.shutdownTimeoutMs));
      logger.log(`[DAEMON][STOP] Initiating graceful shutdown (${reason}, timeout=${timeoutMs}ms). Auto-restart disabled.`);

      const child = activeChild;
      if (!child) {
        const lockExists = fs.existsSync(lockPath);
        logger.log(`[DAEMON][STOP] No active worker process. Lock exists=${lockExists}.`);
        resolve({ ok: true, clean: !lockExists, exitCode: AGENT_EXIT_CODES.CLEAN, exitReason: 'NO_ACTIVE_WORKER', lockRetained: lockExists });
        return;
      }

      let finished = false;
      const forceTimer = setTimeout(() => {
        if (finished) return;
        logger.log(`[DAEMON][STOP_TIMEOUT] Worker PID ${child.pid} did not stop within ${timeoutMs + 3000}ms; terminating process and preserving lock for manual audit.`);
        try { child.kill('SIGKILL'); } catch {}
      }, timeoutMs + 3000);

      child.once('close', (code, signal) => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        const exitReason = classifyAgentExitCode(code);
        const lockExists = fs.existsSync(lockPath);
        const clean = code === AGENT_EXIT_CODES.CLEAN && !lockExists;
        logger.log(`[DAEMON][STOP_COMPLETE] Worker PID ${child.pid} exited (code=${code}, signal=${signal}, reason=${exitReason}, lockRetained=${lockExists}).`);
        resolve({
          ok: true,
          clean,
          exitCode: code,
          signal,
          exitReason,
          lockRetained: lockExists
        });
      });

      try {
        if (child.connected) {
          child.send({ type: 'SHUTDOWN', timeoutMs });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        try { child.kill('SIGTERM'); } catch {}
      }
    });
    return shutdownPromise;
  }

  function startAgent() {
    if (isTerminating) return;
    try {
      assertRecoveryOwnership({
        lifecycleGuard,
        ownerPath,
        ownerRecord,
        ...(recoverySession && !recoveryCommitted ? {
          recoveryLockPath: recoverySession.recoveryLockPath,
          recoveryLockContent: recoverySession.recoveryLockContent
        } : {})
      }, 'BEFORE_WORKER_SPAWN');
    } catch (err) {
      const reason = err && err.message ? err.message : 'DAEMON_OWNERSHIP_LOST';
      logger.log(`[DAEMON][FAIL_CLOSED] ${reason}`);
      cleanupAndExit(0, 'FAIL_CLOSED', reason, AGENT_EXIT_CODES.CONFIG_ERROR);
      return;
    }
    let recoveryBudget, initialDelay;
    try {
      recoveryBudget = createSessionRecoveryBudget(controlDir, deviceId, () => fs.readFileSync(ownerPath, 'utf8') === ownerRecord);
      initialDelay = recoveryBudget.initialDelay();
    } catch {
      logger.log('[DAEMON][FAIL_CLOSED] Recovery state could not be verified.');
      cleanupAndExit(0, 'FAIL_CLOSED', 'RECOVERY_STATE_UNVERIFIED', AGENT_EXIT_CODES.CONFIG_ERROR);
      return;
    }
    let lastRecoveryRequest = null;
    let registeredTick = null;

    const launchTime = Date.now();
    const useRecoveryMode = !!(recoverySession && !recoveryCommitted);
    const workerArgs = [
      entryScript,
      '--supervised-recovery-delay-ms', String(initialDelay),
      ...(useRecoveryMode ? ['--recovery-mode'] : [])
    ];
    logger.log(`[DAEMON] Starting agent-cli process (lockPath=${lockPath}, recoveryMode=${useRecoveryMode}, initialDelayMs=${initialDelay})...`);
    const child = spawn(process.execPath, workerArgs, {
      cwd: cfg.configDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true
    });

    activeChild = child;
    activeAgentPid = child.pid;
    activeWorkerCreationFileTime = null;
    activeWorkerNonce = null;
    connectionState = 'UNKNOWN';
    lastAckAt = null;
    lastAckTick = null;
    logger.log(`[DAEMON] Agent worker started with PID: ${child.pid}`);
    writeHealth('STARTING', 'WORKER_SPAWNED');

    child.stdout.on('data', (d) => {
      logger.appendRaw(d.toString());
    });

    child.stderr.on('data', (d) => {
      const text = d.toString();
      const lines = text.split(/\r?\n/);
      for (const l of lines) {
        if (l.trim()) logger.appendRaw(`[STDERR] ${l}\n`);
      }
    });

    child.on('message', (msg) => {
      if (activeChild !== child || isTerminating) return;

      if (msg && msg.type === 'WORKER_READY_FOR_CONTEXT') {
        if (msg.pid !== child.pid || msg.deviceId !== deviceId) return;
        try {
          assertRecoveryOwnership({
            lifecycleGuard,
            ownerPath,
            ownerRecord,
            ...(useRecoveryMode && recoverySession && !recoveryCommitted ? {
              recoveryLockPath: recoverySession.recoveryLockPath,
              recoveryLockContent: recoverySession.recoveryLockContent
            } : {})
          }, 'WORKER_CONTEXT_HANDSHAKE');
        } catch (err) {
          failClosed(err && err.message ? err.message : 'DAEMON_OWNERSHIP_LOST');
          return;
        }
        try {
          if (useRecoveryMode && recoverySession && !recoveryCommitted) {
            child.send({
              type: 'RECOVERY_AUTHORIZATION',
              recoveryAuthorization: recoverySession.recoveryAuthorization,
              daemonInstanceId: instanceId,
              bootEpochFingerprint: bootIdentity.bootEpochFingerprint
            }, () => {});
          } else {
            child.send({
              type: 'SUPERVISOR_CONTEXT',
              daemonInstanceId: instanceId,
              bootEpochFingerprint: bootIdentity.bootEpochFingerprint
            }, () => {});
          }
        } catch {}
        return;
      }

      if (msg && msg.type === 'RECOVERY_TICKET_RENEW') {
        if (msg.pid !== child.pid || msg.deviceId !== deviceId || !recoverySession || recoveryCommitted ||
            typeof msg.requestId !== 'string') return;
        try {
          assertRecoveryOwnership({
            lifecycleGuard,
            ownerPath,
            ownerRecord,
            recoveryLockPath: recoverySession.recoveryLockPath,
            recoveryLockContent: recoverySession.recoveryLockContent
          }, 'BEFORE_TICKET_RENEW');
        } catch (err) {
          failClosed(err && err.message ? err.message : 'DAEMON_OWNERSHIP_LOST');
          return;
        }
        void renewRecoveryPreflight({
          gatewayUrl,
          agentToken: childEnv.AGENT_TOKEN,
          deviceId,
          previousInstanceId: recoverySession.recoveryAuthorization.previousInstanceId,
          newInstanceId: recoverySession.recoveryAuthorization.newInstanceId,
          previousBootFingerprint: recoverySession.recoveryAuthorization.previousBootFingerprint,
          currentBootFingerprint: recoverySession.recoveryAuthorization.currentBootFingerprint,
          recoveryEpoch: msg.currentEpoch
        }, probeOptions).then((res) => {
          if (activeChild !== child || isTerminating || !recoverySession || recoveryCommitted) return;
          try {
            assertRecoveryOwnership({
              lifecycleGuard,
              ownerPath,
              ownerRecord,
              recoveryLockPath: recoverySession.recoveryLockPath,
              recoveryLockContent: recoverySession.recoveryLockContent
            }, 'AFTER_TICKET_RENEW');
          } catch (err) {
            failClosed(err && err.message ? err.message : 'DAEMON_OWNERSHIP_LOST');
            return;
          }
          if (res.ok) {
            recoverySession.recoveryAuthorization = {
              ...recoverySession.recoveryAuthorization,
              recoveryTicket: res.data.recoveryTicket,
              recoveryEpoch: res.data.recoveryEpoch,
              recoveryNonce: res.nonce,
              expiresAt: res.data.expiresAt
            };
            try {
              child.send({
                type: 'RECOVERY_TICKET_RENEW_RESULT',
                requestId: msg.requestId,
                ok: true,
                recoveryTicket: res.data.recoveryTicket,
                recoveryEpoch: res.data.recoveryEpoch,
                recoveryNonce: res.nonce,
                expiresAt: res.data.expiresAt
              }, () => {});
            } catch {}
          } else {
            logger.log(`[DAEMON][RECOVERY_RENEW_DENIED] ${res.reason}`);
            try {
              child.send({
                type: 'RECOVERY_TICKET_RENEW_RESULT',
                requestId: msg.requestId,
                ok: false,
                reason: res.reason
              }, () => {});
            } catch {}
          }
        });
        return;
      }

      if (msg && msg.type === 'RECOVERY_SESSION_REGISTERED') {
        if (msg.pid !== child.pid || msg.deviceId !== deviceId || !recoverySession || recoveryCommitted ||
            typeof msg.requestId !== 'string') return;
        try {
          if (typeof overrides.beforeCommitHook === 'function') {
            overrides.beforeCommitHook({ sessionId: msg.sessionId, recoveryEpoch: msg.recoveryEpoch });
          }
          commitRecoveryJournal({
            controlDir,
            deviceHash,
            deviceId,
            ownerPath,
            ownerRecord,
            journalPath: recoverySession.journalPath,
            backupDir: recoverySession.backupDir,
            recoveryLockPath: recoverySession.recoveryLockPath,
            recoveryLockContent: recoverySession.recoveryLockContent,
            lifecycleGuard,
            sessionId: msg.sessionId,
            recoveryEpoch: msg.recoveryEpoch
          });
          recoveryCommitted = true;
          recoverySession = null;
          if (typeof overrides.afterCommitHook === 'function') {
            overrides.afterCommitHook({ sessionId: msg.sessionId, recoveryEpoch: msg.recoveryEpoch });
          }
          logger.log(`[DAEMON][RECOVERY] Recovery journal committed for session ${msg.sessionId || '<unknown>'}.`);
          try {
            child.send({
              type: 'RECOVERY_JOURNAL_COMMITTED',
              requestId: msg.requestId,
              committed: true
            }, () => {});
          } catch {}
        } catch (err) {
          const reason = err && err.message ? err.message : 'RECOVERY_JOURNAL_COMMIT_FAILED';
          logger.log(`[DAEMON][FAIL_CLOSED] ${reason}`);
          try {
            child.send({
              type: 'RECOVERY_JOURNAL_COMMITTED',
              requestId: msg.requestId,
              committed: false,
              reason
            }, () => {});
          } catch {}
          failClosed(reason);
        }
        return;
      }

      if (msg && msg.type === 'SESSION_RECOVERY_RESERVE') {
        if (msg.pid !== child.pid || msg.deviceId !== deviceId || typeof msg.stable !== 'boolean' ||
            typeof msg.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(msg.requestId)) return;
        // Only one grant for each disconnected worker session; external STATUS/SHUTDOWN IPC cannot reserve.
        if (lastRecoveryRequest !== null || registeredTick === null || connectionState !== 'DISCONNECTED') return;
        lastRecoveryRequest = msg.requestId;
        let reservation;
        try {
          const lock = readBoundedJson(lockPath, 4096);
          if (lock.pid !== child.pid || lock.deviceId !== deviceId || !isProcessAlive(child.pid)) throw new Error('Worker ownership mismatch');
          const now = performance.now();
          const stable = msg.stable && now - registeredTick >= 30 * 60_000 && lastAckTick !== null && now - lastAckTick <= 45_000;
          reservation = recoveryBudget.reserve(stable);
        } catch {
          logger.log('[DAEMON][SESSION_RECOVERY] Durable reservation denied; operator audit required.');
        }
        try {
          child.send({ type: 'SESSION_RECOVERY_RESULT', requestId: msg.requestId, ...(reservation || {}) }, () => {});
        } catch {}
        return;
      }
      if (msg && msg.type === 'AGENT_CONNECTION_HEALTH') {
        if (msg.pid !== child.pid || msg.deviceId !== deviceId ||
            !['CONNECTING', 'REGISTERED', 'HEARTBEAT_ACK', 'DISCONNECTED', 'RECONNECT_BACKOFF', 'FENCED', 'POLICY_REJECTED', 'STOPPED'].includes(msg.state)) return;
        connectionState = msg.state;
        if (msg.state === 'CONNECTING') { registeredTick = null; lastAckTick = null; lastAckAt = null; }
        if (msg.state === 'REGISTERED') {
          lastRecoveryRequest = null;
          registeredTick = performance.now();
        }
        if (msg.state === 'HEARTBEAT_ACK') {
          lastAckAt = new Date().toISOString();
          lastAckTick = performance.now();
        }
        return;
      }
      if (msg && msg.type === 'AGENT_STARTED') {
        if (msg.pid !== child.pid || msg.deviceId !== deviceId || msg.lockPath !== lockPath) {
          failClosed('WORKER_IDENTITY_MISMATCH');
          return;
        }
        activeAgentPid = child.pid;
        activeWorkerCreationFileTime = typeof msg.creationFileTime === 'string' ? msg.creationFileTime : null;
        activeWorkerNonce = typeof msg.nonce === 'string' ? msg.nonce : null;
        try {
          if (activeWorkerCreationFileTime) {
            updateOwnerWorkerProcess({
              pid: child.pid,
              creationFileTime: activeWorkerCreationFileTime,
              nonce: activeWorkerNonce
            });
          }
          writeControlFile();
        } catch (err) {
          logger.log(`[DAEMON][CONTROL_PUBLISH_ERROR] ${formatSanitizedControlPublishError(err)}`);
          failClosed('IPC_CONTROL_PUBLISH_FAILURE');
          return;
        }
        logger.log(`[DAEMON] Lock ownership confirmed for PID ${activeAgentPid} (${msg.lockPath || lockPath}).`);
        writeHealth('WORKER_RUNNING', 'LOCAL_LOCK_CONFIRMED');
      }
    });

    child.on('close', (code, signal) => {
      const lifespan = Date.now() - launchTime;
      const reason = classifyAgentExitCode(code);
      lastExitClassification = reason;
      if (activeChild === child) {
        activeChild = null;
        activeAgentPid = null;
        activeWorkerCreationFileTime = null;
        activeWorkerNonce = null;
        connectionState = 'DISCONNECTED';
        try { writeControlFile(); } catch (err) {
          logger.log(`[DAEMON][CONTROL_PUBLISH_ERROR] ${formatSanitizedControlPublishError(err)}`);
          failClosed('IPC_CONTROL_PUBLISH_FAILURE');
          return;
        }
      }

      logger.log(`[DAEMON] Agent worker PID ${child.pid} exited (code=${code}, signal=${signal}, reason=${reason}, lived=${Math.round(lifespan / 1000)}s).`);

      if (isTerminating) return;

      if (code !== null && NON_RETRYABLE_EXIT_CODES.has(code)) {
        logger.log(`[DAEMON][FAIL_CLOSED] Non-retryable termination (${reason}, code=${code}). Auto-restart halted; Lock exists=${fs.existsSync(lockPath)}. Exiting daemon with 0.`);
        cleanupAndExit(0, 'FAIL_CLOSED', reason, code);
        return;
      }

      // Bounded supervisor lifetime budget: slow recurring failures must not evade the breaker.
      consecutiveRapidExits++;

      if (consecutiveRapidExits >= cfg.maxRapidRestarts) {
        logger.log(`[DAEMON][CIRCUIT_BREAKER] Detected ${consecutiveRapidExits} unexpected worker exits (limit=${cfg.maxRapidRestarts}). Halting auto-restart fail-closed; exiting daemon with 0.`);
        cleanupAndExit(0, 'CIRCUIT_BREAKER', reason, code);
        return;
      }

      const delay = Math.min(30000, Math.round(3000 * Math.pow(1.5, Math.max(0, consecutiveRapidExits - 1))));
      logger.log(`[DAEMON][RESTART] Transient failure (${reason}); restarting in ${(delay / 1000).toFixed(1)}s (rapidCrashCount=${consecutiveRapidExits}/${cfg.maxRapidRestarts})...`);
      writeHealth('RESTART_BACKOFF', reason, code);
      restartTimer = setTimeout(() => {
        restartTimer = null;
        startAgent();
      }, delay);
    });

    child.on('error', (err) => {
      logger.log(`[DAEMON] Child spawn error: ${redactSensitiveLogLine(err.message)}`);
    });
    try { writeControlFile(); } catch (err) {
      logger.log(`[DAEMON][CONTROL_PUBLISH_ERROR] ${formatSanitizedControlPublishError(err)}`);
      failClosed('IPC_CONTROL_PUBLISH_FAILURE');
    }
  }

  async function handleIpcRequest(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) return { response: { ok: false, error: 'INVALID_REQUEST' } };
    if (!constantTimeTokenMatch(req.token, ipcSecret)) return { response: { ok: false, error: 'UNAUTHORIZED' } };
    if (typeof req.deviceId !== 'string' || req.deviceId.toLowerCase() !== deviceId.toLowerCase()) {
      return { response: { ok: false, error: 'DEVICE_MISMATCH' } };
    }
    if (req.action === 'STATUS') {
      let lockOwnerPid = null;
      try { if (fs.existsSync(lockPath)) lockOwnerPid = JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid ?? null; } catch {}
      return { response: {
        ok: true,
        schemaVersion: 2,
        daemonPid: process.pid,
        daemonCreationFileTime: selfProcess.creationFileTime,
        startedAt: daemonStartedAt,
        agentPid: activeAgentPid,
        workerCreationFileTime: activeWorkerCreationFileTime,
        bootEpochFingerprint: bootIdentity.bootEpochFingerprint,
        deviceId,
        instanceId,
        agentName: agentName || `Local-Agent-${os.hostname()}`,
        releaseDir: cfg.releaseDir,
        configDir: cfg.configDir,
        logFile: logger.logFile,
        lockPath,
        lockExists: fs.existsSync(lockPath),
        lockOwnerPid,
        isTerminating,
        consecutiveRapidExits,
        lastExitClassification,
        recoveryPendingCommit: !recoveryCommitted,
        gatewayConnection: gatewayConnection(),
        uptimeMs: Date.now() - daemonStartedAt
      }};
    }
    if (req.action === 'SHUTDOWN') {
      const result = await initiateGracefulShutdown('IPC SHUTDOWN', req.timeoutMs);
      return { response: { ...result, deviceId, daemonPid: process.pid, instanceId }, shutdown: true };
    }
    return { response: { ok: false, error: 'FORBIDDEN_ACTION' } };
  }

  function failClosed(reason) {
    logger.log(`[DAEMON][FAIL_CLOSED] ${reason}; stopping target worker.`);
    writeHealth('FAIL_CLOSED', reason);
    void initiateGracefulShutdown(reason).then(result => cleanupAndExit(0, 'FAIL_CLOSED', reason, result.exitCode ?? null));
  }

  function startOptionalShutdownWatcher() {
    if (typeof overrides.startShutdownWatcher === 'function') {
      shutdownWatcherHandle = overrides.startShutdownWatcher({
        daemonPid: process.pid,
        daemonCreationFileTime: selfProcess.creationFileTime,
        deviceId,
        logger,
        onOsShutdown: (timeoutMs) => {
          logger.log(`[DAEMON][OS_SHUTDOWN] Graceful OS shutdown signal received (timeout=${timeoutMs}ms).`);
          void initiateGracefulShutdown('OS_WM_ENDSESSION', timeoutMs).then((res) => {
            try { shutdownWatcherHandle?.notifyDrainComplete(); } catch {}
            const clean = !!(res && res.clean);
            const phase = clean ? 'STOPPED' : 'STOPPED_UNCLEAN';
            const exitReason = clean ? 'OS_GRACEFUL_SHUTDOWN' : 'OS_SHUTDOWN_DRAIN_TIMEOUT';
            cleanupAndExit(0, phase, exitReason, res ? (res.exitCode ?? null) : null, {
              trigger: 'OS_WM_ENDSESSION',
              preserveMailboxForResponse: false
            });
          });
        }
      });
      return;
    }
    if (process.platform === 'win32' || overrides.watcherExePath) {
      shutdownWatcherHandle = startWindowsShutdownWatcher({
        releaseDir: cfg.releaseDir,
        daemonPid: process.pid,
        daemonCreationFileTime: selfProcess.creationFileTime,
        drainTimeoutMs: Math.min(3500, cfg.shutdownTimeoutMs),
        logger,
        watcherExePath: overrides.watcherExePath,
        onWatcherReady: overrides.onWatcherReady,
        onOsShutdown: (timeoutMs) => {
          void initiateGracefulShutdown('OS_WM_ENDSESSION', timeoutMs).then((res) => {
            try { shutdownWatcherHandle?.notifyDrainComplete(); } catch {}
            const clean = !!(res && res.clean);
            const phase = clean ? 'STOPPED' : 'STOPPED_UNCLEAN';
            const exitReason = clean ? 'OS_GRACEFUL_SHUTDOWN' : 'OS_SHUTDOWN_DRAIN_TIMEOUT';
            cleanupAndExit(0, phase, exitReason, res ? (res.exitCode ?? null) : null, {
              trigger: 'OS_WM_ENDSESSION',
              preserveMailboxForResponse: false
            });
          });
        }
      }, probeOptions);
    }
  }

  if (ipcTransport === 'mailbox') {
    // Windows Node net.createServer cannot specify a per-user named-pipe DACL.
    // The local IPC endpoint is instead an exclusively owned, SID-restricted mailbox.
    // No TCP or named-pipe listener is created on Windows.
    mailboxTimer = setInterval(async () => {
      if (mailboxBusy) return;
      mailboxBusy = true;
      try {
        const requests = fs.readdirSync(ipcEndpoint).filter(name => /^req-[a-f0-9]{32}\.json$/.test(name)).slice(0, 16);
        for (const name of requests) {
          const requestPath = path.join(ipcEndpoint, name);
          const responsePath = path.join(ipcEndpoint, name.replace(/^req-/, 'resp-'));
          let req;
          try { req = readBoundedJson(requestPath, 4096); } catch {
            try { fs.unlinkSync(requestPath); } catch {}
            continue;
          }
          // Consume once; never repeat a request after handling it.
          try { fs.unlinkSync(requestPath); } catch { continue; }
          const result = await handleIpcRequest(req);
          atomicJson(responsePath, result.response);
          if (result.shutdown) {
            const clean = !!(result.response && result.response.clean);
            cleanupAndExit(
              0,
              clean ? 'STOPPED' : 'STOPPED_UNCLEAN',
              clean ? 'OPERATOR_STOP' : (result.response?.lockRetained ? 'LOCK_RETAINED' : 'WORKER_UNCLEAN_EXIT'),
              result.response?.exitCode ?? null,
              { trigger: 'IPC_SHUTDOWN', preserveMailboxForResponse: true }
            );
            return;
          }
        }
      } catch {
        failClosed('IPC_MAILBOX_FAILURE');
      } finally { mailboxBusy = false; }
    }, 100);
    try {
      writeControlFile();
      logger.log('[DAEMON] Private Windows IPC mailbox ready.');
      startOptionalShutdownWatcher();
      startAgent();
    } catch { failClosed('IPC_INITIALIZATION_FAILURE'); }
  } else {
    ipcServer = net.createServer((socket) => {
      let buffer = '';
      let handled = false;
      socket.setEncoding('utf8');
      socket.setTimeout(5000, () => socket.destroy());
      socket.on('error', () => {});
      socket.on('data', async (chunk) => {
        if (handled) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer, 'utf8') > 4096) {
          handled = true;
          socket.end(JSON.stringify({ ok: false, error: 'PAYLOAD_TOO_LARGE' }) + '\n');
          return;
        }
        const nl = buffer.indexOf('\n');
        if (nl < 0) return;
        handled = true;
        socket.setTimeout(0);
        let req;
        try { req = JSON.parse(buffer.slice(0, nl)); } catch {
          socket.end(JSON.stringify({ ok: false, error: 'INVALID_JSON' }) + '\n');
          return;
        }
        try {
          const result = await handleIpcRequest(req);
          if (result.shutdown) {
            const clean = !!(result.response && result.response.clean);
            const finish = () => cleanupAndExit(
              0,
              clean ? 'STOPPED' : 'STOPPED_UNCLEAN',
              clean ? 'OPERATOR_STOP' : (result.response?.lockRetained ? 'LOCK_RETAINED' : 'WORKER_UNCLEAN_EXIT'),
              result.response?.exitCode ?? null,
              { trigger: 'IPC_SHUTDOWN', preserveMailboxForResponse: false }
            );
            socket.once('close', finish);
            socket.end(JSON.stringify(result.response) + '\n', finish);
            setTimeout(finish, 1000).unref();
          } else socket.end(JSON.stringify(result.response) + '\n');
        } catch { failClosed('IPC_REQUEST_FAILURE'); }
      });
    });
    ipcServer.on('error', () => failClosed('IPC_SERVER_FAILURE'));
    ipcServer.listen(ipcEndpoint, () => {
      ownsIpcEndpoint = true;
      try {
        fs.chmodSync(ipcEndpoint, 0o600);
        writeControlFile();
        logger.log('[DAEMON] Private local IPC socket ready.');
        startOptionalShutdownWatcher();
        startAgent();
      } catch { failClosed('IPC_INITIALIZATION_FAILURE'); }
    });
  }

  function handleSignalShutdown(sig) {
    void initiateGracefulShutdown(sig).then((res) => {
      const clean = !!(res && res.clean);
      cleanupAndExit(
        0,
        clean ? 'STOPPED' : 'STOPPED_UNCLEAN',
        clean ? 'OPERATOR_STOP' : (res?.lockRetained ? 'LOCK_RETAINED' : 'SIGNAL_SHUTDOWN_UNCLEAN'),
        res?.exitCode ?? null,
        { trigger: 'SIGNAL_STOP', preserveMailboxForResponse: false }
      );
    });
  }

  process.on('SIGINT', () => handleSignalShutdown('SIGINT'));
  process.on('SIGTERM', () => handleSignalShutdown('SIGTERM'));
  process.on('SIGHUP', () => handleSignalShutdown('SIGHUP'));
}

if (require.main === module) {
  runDaemon().catch(() => {
    // Configuration and initialization errors require operator correction, not scheduler retries.
    console.error('[DAEMON][FAIL_CLOSED] Unable to initialize service configuration or supervisor.');
    process.exitCode = 0;
  });
}

module.exports = { runDaemon };
