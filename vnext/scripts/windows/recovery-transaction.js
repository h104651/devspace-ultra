const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  assertPrivateDirectory,
  assertPrivateFile,
  atomicJson,
  readBoundedJson
} = require('./ipc-security');
const {
  isValidFileTimeString,
  validateBootIdentitySchema,
  probeWindowsBootIdentity,
  verifyConfirmedNewBoot,
  probeProcessIdentity,
  probeSelfProcessIdentity,
  classifyProcessIdentity
} = require('./windows-boot-identity');
const { acquireOsLifecycleGuard } = require('./lifecycle-guard');
const os = require('os');

const MAX_PREFLIGHT_WAIT_MS = 120_000;
const MAX_SESSION_RECOVERY_COOLDOWN_MS = 300_000;
const HEX32_REGEX = /^[a-f0-9]{32}$/;
const HEX64_REGEX = /^[a-f0-9]{64}$/;
const CLEAN_STOP_REASONS = new Set(['OPERATOR_STOP', 'OS_GRACEFUL_SHUTDOWN']);
const CLEAN_STOP_TRIGGERS = new Set(['IPC_SHUTDOWN', 'OS_WM_ENDSESSION', 'SIGNAL_STOP']);

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key) && typeof env[key] === 'string') {
    return env[key];
  }
  const target = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === target && typeof v === 'string') return v;
  }
  return undefined;
}

function assertSafeLockDirectory(lockDir) {
  if (!fs.existsSync(lockDir)) {
    return assertPrivateDirectory(lockDir, true);
  }
  return assertPrivateDirectory(lockDir, false, { allowTrustedInherited: true });
}

function buildPreflightHttpUrl(gatewayUrl) {
  const parsed = new URL(gatewayUrl);
  if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
  else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
  else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_GATEWAY_URL_PROTOCOL');
  }
  parsed.pathname = '/api/agent/recovery/preflight';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function buildDiagnosticPath(controlDir, deviceHash) {
  return path.join(controlDir, `${deviceHash}.recovery-diagnostic.json`);
}

function writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, state, reason, extra = {}) {
  try {
    const diagPath = buildDiagnosticPath(controlDir, deviceHash);
    atomicJson(diagPath, {
      version: 1,
      deviceId,
      state,
      reason,
      recordedAt: new Date().toISOString(),
      ...extra
    });
  } catch {
    // Diagnostic write must never leak secrets or mask fail-closed exit.
  }
}

function resolveBackupRoot(controlDir, env = process.env) {
  const explicit = readEnvCaseInsensitive(env, 'DEVSPACE_AGENT_BACKUP_DIR');
  if (explicit && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = readEnvCaseInsensitive(env, 'LOCALAPPDATA') || process.env.LOCALAPPDATA;
    if (localAppData && localAppData.trim()) {
      return path.join(path.resolve(localAppData.trim()), 'devspace-ultra-backups');
    }
  }
  return path.join(path.dirname(path.resolve(controlDir)), 'devspace-ultra-backups');
}

function defaultBackupRoot(controlDir, env = process.env) {
  return resolveBackupRoot(controlDir, env);
}

function resolveServiceDirectories(options = {}) {
  const processEnv = options.processEnv || process.env;
  const fileEnv = options.fileEnv || {};
  const explicitControl = options.controlDir || readEnvCaseInsensitive(processEnv, 'DEVSPACE_AGENT_CONTROL_DIR');
  const controlDir = explicitControl && String(explicitControl).trim()
    ? path.resolve(String(explicitControl).trim())
    : path.join(os.homedir(), '.devspace-ultra', 'agent-control');

  const explicitLock = options.lockDir ||
    readEnvCaseInsensitive(fileEnv, 'DEVSPACE_AGENT_LOCK_DIR') ||
    readEnvCaseInsensitive(processEnv, 'DEVSPACE_AGENT_LOCK_DIR');
  const lockDir = explicitLock && String(explicitLock).trim()
    ? path.resolve(String(explicitLock).trim())
    : path.join(os.homedir(), '.devspace-ultra', 'agent-locks');

  const explicitBackup = options.backupRoot ||
    readEnvCaseInsensitive(fileEnv, 'DEVSPACE_AGENT_BACKUP_DIR') ||
    readEnvCaseInsensitive(processEnv, 'DEVSPACE_AGENT_BACKUP_DIR');
  const backupEnv = {
    ...(readEnvCaseInsensitive(processEnv, 'LOCALAPPDATA') ? { LOCALAPPDATA: readEnvCaseInsensitive(processEnv, 'LOCALAPPDATA') } : {}),
    ...(explicitBackup && String(explicitBackup).trim() ? { DEVSPACE_AGENT_BACKUP_DIR: String(explicitBackup).trim() } : {})
  };
  const backupRoot = resolveBackupRoot(controlDir, backupEnv);
  return { controlDir, lockDir, backupRoot };
}

function assertSafeBackupRoot(backupRoot, createIfMissing = false) {
  const resolved = path.resolve(backupRoot);
  let exists = false;
  try {
    fs.lstatSync(resolved);
    exists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw new Error('IPC_ACL_INVALID_BACKUP_DIR');
    }
  }
  try {
    assertPrivateDirectory(resolved, !exists && createIfMissing);
  } catch {
    throw new Error('IPC_ACL_INVALID_BACKUP_DIR');
  }
  return resolved;
}

function readPersistedCooldownDelayMs(controlDir, deviceHash, now = Date.now) {
  const statePath = path.join(controlDir, `${deviceHash}.session-recovery.json`);
  try {
    fs.lstatSync(statePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return 0;
    throw err;
  }
  assertPrivateFile(statePath);
  const value = readBoundedJson(statePath, 4096);
  if (value.version !== 1 || !Number.isInteger(value.count) || value.count < 1 || value.count > 3 ||
      !Number.isSafeInteger(value.notBefore) || value.notBefore <= 0) {
    throw new Error('RECOVERY_STATE_UNVERIFIED');
  }
  const delay = Math.max(0, value.notBefore - now());
  if (delay > MAX_SESSION_RECOVERY_COOLDOWN_MS) {
    throw new Error('RECOVERY_CLOCK_UNVERIFIED');
  }
  return delay;
}

function scanResidualArtifacts(controlDir, lockDir, deviceHash) {
  const prefix = `${deviceHash}.`;
  const controlEntries = fs.existsSync(controlDir) ? fs.readdirSync(controlDir) : [];
  const lockEntries = fs.existsSync(lockDir) ? fs.readdirSync(lockDir) : [];

  const found = {
    daemonLock: null,
    control: null,
    health: null,
    workerLock: null,
    journal: null,
    recoveryLock: null,
    mailboxes: [],
    unknown: []
  };

  for (const name of controlEntries) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(controlDir, name);
    if (name === `${deviceHash}.daemon.lock`) found.daemonLock = full;
    else if (name === `${deviceHash}.control.json`) found.control = full;
    else if (name === `${deviceHash}.health.json`) found.health = full;
    else if (name === `${deviceHash}.recovery-journal.json`) found.journal = full;
    else if (name === `${deviceHash}.recovery.lock`) found.recoveryLock = full;
    else if (
      name === `${deviceHash}.session-recovery.json` ||
      name === `${deviceHash}.monitor-health.json` ||
      name === `${deviceHash}.recovery-diagnostic.json` ||
      name === `${deviceHash}.lifecycle.guard`
    ) {
      continue;
    } else if (/^[a-f0-9]{64}\.[a-f0-9]{32}\.ipc$/.test(name)) {
      found.mailboxes.push({ name, full, instanceId: name.split('.')[1] });
    } else {
      found.unknown.push(full);
    }
  }

  for (const name of lockEntries) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(lockDir, name);
    if (name === `${deviceHash}.lock`) found.workerLock = full;
    else found.unknown.push(full);
  }

  return found;
}

function readVerifiedJson(filePath, maxBytes = 65536) {
  assertPrivateFile(filePath);
  return readBoundedJson(filePath, maxBytes);
}

function validateSchemaV2DaemonLock(record, expectedDeviceId) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, reason: 'CORRUPT_OWNERSHIP_RECORD' };
  }
  if (record.schemaVersion !== 2 || !record.bootIdentity || !record.daemonProcess) {
    return { ok: false, reason: 'LEGACY_RECORD_UNVERIFIABLE' };
  }
  if (typeof record.deviceId !== 'string' || record.deviceId.toLowerCase() !== expectedDeviceId.toLowerCase()) {
    return { ok: false, reason: 'OWNERSHIP_DEVICE_MISMATCH' };
  }
  if (!HEX32_REGEX.test(record.instanceId || '')) {
    return { ok: false, reason: 'CORRUPT_OWNERSHIP_RECORD' };
  }
  const bootCheck = validateBootIdentitySchema(record.bootIdentity, { requireBootTypeZero: false });
  if (!bootCheck.valid) {
    return { ok: false, reason: `CORRUPT_BOOT_IDENTITY:${bootCheck.reason}` };
  }
  const dp = record.daemonProcess;
  if (!Number.isInteger(dp.pid) || dp.pid <= 0 || !isValidFileTimeString(dp.creationFileTime)) {
    return { ok: false, reason: 'LEGACY_OR_CORRUPT_DAEMON_PROCESS' };
  }
  if (record.workerProcess !== null && record.workerProcess !== undefined) {
    const wp = record.workerProcess;
    if (!wp || typeof wp !== 'object' || !Number.isInteger(wp.pid) || wp.pid <= 0 || !isValidFileTimeString(wp.creationFileTime)) {
      return { ok: false, reason: 'CORRUPT_WORKER_PROCESS_RECORD' };
    }
  }
  return { ok: true };
}

function verifyCleanShutdownState(residuals, expectedDeviceId, options = {}) {
  if (!residuals.health) {
    return { ok: false, reason: 'ORPHAN_MAILBOX_WITHOUT_CLEAN_STOP' };
  }

  let health;
  try {
    health = readVerifiedJson(residuals.health, 4096);
  } catch (err) {
    if (err && String(err.message || '').includes('IPC_ACL')) {
      return { ok: false, reason: 'IPC_ACL_INVALID' };
    }
    return { ok: false, reason: 'CORRUPT_HEALTH_RECORD' };
  }

  if (!health || typeof health !== 'object' || Array.isArray(health) ||
      health.version !== 1 ||
      typeof health.deviceId !== 'string' || health.deviceId.toLowerCase() !== expectedDeviceId.toLowerCase() ||
      !HEX32_REGEX.test(health.instanceId || '') ||
      !Number.isInteger(health.daemonPid) || health.daemonPid <= 0 ||
      typeof health.phase !== 'string' || typeof health.reason !== 'string' ||
      typeof health.recordedAt !== 'string' || !Number.isFinite(Date.parse(health.recordedAt))) {
    return { ok: false, reason: 'CORRUPT_OR_UNVERIFIED_HEALTH_RECORD' };
  }

  if (health.phase === 'STOPPED_UNCLEAN') {
    return { ok: false, reason: 'PRIOR_STOP_UNCLEAN' };
  }
  if (health.phase === 'FAIL_CLOSED' || health.phase === 'CIRCUIT_BREAKER') {
    return { ok: false, reason: `PRIOR_DAEMON_${health.phase}` };
  }
  if (health.phase !== 'STOPPED') {
    return { ok: false, reason: 'UNRECONCILED_HEALTH_STATE_WITHOUT_OWNER' };
  }
  if (!CLEAN_STOP_REASONS.has(health.reason)) {
    return { ok: false, reason: 'UNVERIFIED_STOP_REASON' };
  }
  if (health.workerPid !== null && health.workerPid !== undefined) {
    return { ok: false, reason: 'CLEAN_STOP_WORKER_STILL_RECORDED' };
  }
  if (health.exitCode !== null && health.exitCode !== undefined && health.exitCode !== 0) {
    return { ok: false, reason: 'CLEAN_STOP_NONZERO_WORKER_EXIT' };
  }

  let mode;
  if (health.cleanShutdown !== undefined) {
    const cs = health.cleanShutdown;
    if (!cs || typeof cs !== 'object' || Array.isArray(cs) ||
        cs.schemaVersion !== 2 ||
        cs.verified !== true ||
        cs.lockReleased !== true ||
        !CLEAN_STOP_TRIGGERS.has(cs.trigger) ||
        cs.daemonPid !== health.daemonPid ||
        !isValidFileTimeString(cs.daemonCreationFileTime) ||
        !HEX64_REGEX.test(cs.bootEpochFingerprint || '') ||
        (cs.workerExitCode !== null && cs.workerExitCode !== undefined && cs.workerExitCode !== 0) ||
        typeof cs.stoppedAt !== 'string' || !Number.isFinite(Date.parse(cs.stoppedAt))) {
      return { ok: false, reason: 'CORRUPT_CLEAN_SHUTDOWN_EVIDENCE' };
    }
    const procCheck = classifyProcessIdentity(
      { pid: cs.daemonPid, creationFileTime: cs.daemonCreationFileTime },
      probeProcessIdentity(cs.daemonPid, options)
    );
    if (procCheck.status === 'SAME_PROCESS_STILL_ALIVE') {
      return { ok: false, reason: 'PRIOR_DAEMON_STILL_ALIVE' };
    }
    if (procCheck.status === 'INDETERMINATE') {
      return { ok: false, reason: `PRIOR_DAEMON_STATUS_INDETERMINATE:${procCheck.reason}` };
    }
    mode = 'v2';
  } else {
    // Legacy v1 clean stop compatibility (e.g., upgrading from Issue #29 release after OPERATOR_STOP).
    if (health.reason !== 'OPERATOR_STOP') {
      return { ok: false, reason: 'LEGACY_STOP_REASON_UNVERIFIABLE' };
    }
    const probed = probeProcessIdentity(health.daemonPid, options);
    if (!probed || probed.status === 'INDETERMINATE') {
      return { ok: false, reason: `PRIOR_DAEMON_STATUS_INDETERMINATE:${probed?.reason || 'UNKNOWN'}` };
    }
    if (probed.status === 'FOUND') {
      const exe = String(probed.executablePath || '');
      if (/(?:^|[\\/])node(?:\.exe)?$/i.test(exe)) {
        return { ok: false, reason: 'PRIOR_LEGACY_DAEMON_STILL_ALIVE' };
      }
    }
    mode = 'legacy_v1';
  }

  let emptyMailboxToClean = null;
  if (residuals.mailboxes.length > 1) {
    return { ok: false, reason: 'MULTIPLE_RESIDUAL_MAILBOXES' };
  }
  if (residuals.mailboxes.length === 1) {
    const mb = residuals.mailboxes[0];
    try {
      assertPrivateDirectory(mb.full, false);
    } catch {
      return { ok: false, reason: 'IPC_ACL_INVALID' };
    }
    if (mb.instanceId !== health.instanceId) {
      return { ok: false, reason: 'RESIDUAL_MAILBOX_INSTANCE_MISMATCH' };
    }
    const entries = fs.readdirSync(mb.full);
    if (entries.length > 0) {
      return { ok: false, reason: 'NON_EMPTY_IPC_MAILBOX' };
    }
    emptyMailboxToClean = mb;
  }

  return {
    ok: true,
    mode,
    health,
    emptyMailboxToClean
  };
}

function validateResidualConsistency(residuals, expectedDeviceId, daemonLock) {
  let controlData = null;
  if (residuals.control) {
    try {
      controlData = readVerifiedJson(residuals.control, 65536);
    } catch (err) {
      if (err && String(err.message || '').includes('IPC_ACL')) throw err;
      return { ok: false, reason: 'CORRUPT_OWNERSHIP_RECORD' };
    }
    if (controlData.schemaVersion !== 2 || !isValidFileTimeString(controlData.daemonCreationFileTime)) {
      return { ok: false, reason: 'LEGACY_RECORD_UNVERIFIABLE' };
    }
    if (typeof controlData.deviceId !== 'string' || controlData.deviceId.toLowerCase() !== expectedDeviceId.toLowerCase() ||
        controlData.instanceId !== daemonLock.instanceId ||
        controlData.daemonPid !== daemonLock.daemonProcess.pid ||
        controlData.daemonCreationFileTime !== daemonLock.daemonProcess.creationFileTime ||
        controlData.bootEpochFingerprint !== daemonLock.bootIdentity.bootEpochFingerprint) {
      return { ok: false, reason: 'RESIDUAL_CONTROL_OWNERSHIP_MISMATCH' };
    }
  }

  let workerLockData = null;
  if (residuals.workerLock) {
    try {
      workerLockData = readVerifiedJson(residuals.workerLock, 16384);
    } catch (err) {
      if (err && String(err.message || '').includes('IPC_ACL')) throw err;
      return { ok: false, reason: 'CORRUPT_OWNERSHIP_RECORD' };
    }
    if (workerLockData.schemaVersion !== 2 || !isValidFileTimeString(workerLockData.creationFileTime)) {
      return { ok: false, reason: 'LEGACY_RECORD_UNVERIFIABLE' };
    }
    if (typeof workerLockData.deviceId !== 'string' || workerLockData.deviceId.toLowerCase() !== expectedDeviceId.toLowerCase() ||
        !Number.isInteger(workerLockData.pid) || workerLockData.pid <= 0) {
      return { ok: false, reason: 'CORRUPT_OWNERSHIP_RECORD' };
    }
    if (workerLockData.daemonInstanceId && workerLockData.daemonInstanceId !== daemonLock.instanceId) {
      return { ok: false, reason: 'RESIDUAL_WORKER_DAEMON_INSTANCE_MISMATCH' };
    }
    if (workerLockData.bootEpochFingerprint && workerLockData.bootEpochFingerprint !== daemonLock.bootIdentity.bootEpochFingerprint) {
      return { ok: false, reason: 'RESIDUAL_WORKER_BOOT_MISMATCH' };
    }
    if (daemonLock.workerProcess) {
      if (daemonLock.workerProcess.pid !== workerLockData.pid ||
          daemonLock.workerProcess.creationFileTime !== workerLockData.creationFileTime ||
          (daemonLock.workerProcess.nonce && workerLockData.nonce && daemonLock.workerProcess.nonce !== workerLockData.nonce)) {
        return { ok: false, reason: 'RESIDUAL_WORKER_PROCESS_MISMATCH' };
      }
    }
  }

  if (residuals.health) {
    assertPrivateFile(residuals.health);
  }

  for (const mb of residuals.mailboxes) {
    assertPrivateDirectory(mb.full, false);
    if (mb.instanceId !== daemonLock.instanceId) {
      return { ok: false, reason: 'RESIDUAL_MAILBOX_INSTANCE_MISMATCH' };
    }
    const entries = fs.readdirSync(mb.full);
    if (entries.length > 0) {
      return { ok: false, reason: 'NON_EMPTY_IPC_MAILBOX' };
    }
  }

  return { ok: true, controlData, workerLockData };
}

function verifyDeadPriorProcesses(daemonLock, workerLockData, controlData, options = {}) {
  if (daemonLock && daemonLock.daemonProcess) {
    const procCheck = classifyProcessIdentity(
      daemonLock.daemonProcess,
      probeProcessIdentity(daemonLock.daemonProcess.pid, options)
    );
    if (procCheck.status === 'SAME_PROCESS_STILL_ALIVE') {
      return { ok: false, reason: 'PRIOR_DAEMON_STILL_ALIVE' };
    }
    if (procCheck.status === 'INDETERMINATE') {
      return { ok: false, reason: `PRIOR_DAEMON_STATUS_INDETERMINATE:${procCheck.reason}` };
    }
  } else if (controlData && Number.isInteger(controlData.daemonPid) && isValidFileTimeString(controlData.daemonCreationFileTime)) {
    const procCheck = classifyProcessIdentity(
      { pid: controlData.daemonPid, creationFileTime: controlData.daemonCreationFileTime },
      probeProcessIdentity(controlData.daemonPid, options)
    );
    if (procCheck.status === 'SAME_PROCESS_STILL_ALIVE') {
      return { ok: false, reason: 'PRIOR_DAEMON_STILL_ALIVE' };
    }
    if (procCheck.status === 'INDETERMINATE') {
      return { ok: false, reason: `PRIOR_DAEMON_STATUS_INDETERMINATE:${procCheck.reason}` };
    }
  }

  const workerExpected = (daemonLock && daemonLock.workerProcess) || (workerLockData ? {
    pid: workerLockData.pid,
    creationFileTime: workerLockData.creationFileTime
  } : (controlData && Number.isInteger(controlData.agentPid) && isValidFileTimeString(controlData.workerCreationFileTime) ? {
    pid: controlData.agentPid,
    creationFileTime: controlData.workerCreationFileTime
  } : null));

  if (workerExpected) {
    const workerCheck = classifyProcessIdentity(
      workerExpected,
      probeProcessIdentity(workerExpected.pid, options)
    );
    if (workerCheck.status === 'SAME_PROCESS_STILL_ALIVE') {
      return { ok: false, reason: 'PRIOR_WORKER_STILL_ALIVE' };
    }
    if (workerCheck.status === 'INDETERMINATE') {
      return { ok: false, reason: `PRIOR_WORKER_STATUS_INDETERMINATE:${workerCheck.reason}` };
    }
  }

  return { ok: true };
}

async function defaultHttpPostJson(url, token, body, timeoutMs = 10_000) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  let data = null;
  try {
    data = await resp.json();
  } catch {}
  return { status: resp.status, data };
}

async function requestPreflightOnce(preflightUrl, agentToken, payload, options = {}) {
  const postFn = options.httpPostJson || defaultHttpPostJson;
  try {
    const { status, data } = await postFn(preflightUrl, agentToken, payload, 10_000);
    if (status === 200 && data && data.admitted === true && typeof data.recoveryTicket === 'string') {
      return { outcome: 'ADMITTED', data };
    }
    if (status === 404) {
      return { outcome: 'TERMINAL_DENY', reason: 'GATEWAY_RECOVERY_ENDPOINT_UNSUPPORTED' };
    }
    if (status === 401 || status === 403 || status === 400) {
      return {
        outcome: 'TERMINAL_DENY',
        reason: (data && (data.reason || data.error)) || `GATEWAY_REJECTED_HTTP_${status}`
      };
    }
    if (status === 409) {
      const reason = data && (data.reason || data.error);
      if (reason === 'ACTIVE_SESSION_EXISTS') {
        return { outcome: 'TRANSIENT_RETRY', reason: 'ACTIVE_SESSION_EXISTS' };
      }
      return { outcome: 'TERMINAL_DENY', reason: reason || 'GATEWAY_RECOVERY_CONFLICT' };
    }
    if (status === 429 || status >= 500) {
      return { outcome: 'TRANSIENT_RETRY', reason: `GATEWAY_HTTP_${status}` };
    }
    return { outcome: 'TERMINAL_DENY', reason: `GATEWAY_UNEXPECTED_HTTP_${status}` };
  } catch (err) {
    return {
      outcome: 'TRANSIENT_RETRY',
      reason: `GATEWAY_NETWORK_ERROR:${err && err.code ? err.code : (err && err.message ? err.message : 'FETCH_FAILED')}`
    };
  }
}

async function waitForGatewayPreflight(params, options = {}) {
  const {
    gatewayUrl,
    agentToken,
    deviceId,
    deviceHash,
    controlDir,
    previousInstanceId,
    newInstanceId,
    previousBootFingerprint,
    currentBootFingerprint,
    cooldownDelayMs = 0,
    supersedeInterruptedRecovery,
    logger
  } = params;

  const preflightUrl = buildPreflightHttpUrl(gatewayUrl);
  const monotonicNow = options.monotonicNow || (() => performance.now());
  const sleeper = options.sleep || sleepMs;
  const maxWaitMs = Math.min(
    MAX_PREFLIGHT_WAIT_MS,
    Math.max(0, Number(options.maxPreflightWaitMs ?? process.env.DEVSPACE_RECOVERY_PREFLIGHT_MAX_WAIT_MS ?? MAX_PREFLIGHT_WAIT_MS))
  );

  const startTick = monotonicNow();
  const backoffSchedule = [2000, 4000, 8000, 10000];
  let attempt = 0;

  writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'RECOVERY_PENDING_GATEWAY', 'AWAITING_GATEWAY_PREFLIGHT', {
    previousInstanceId,
    newInstanceId,
    attemptInstanceId: newInstanceId,
    ...(params.bootEpochFingerprint ? { bootEpochFingerprint: params.bootEpochFingerprint } : {}),
    maxWaitMs
  });

  while (true) {
    attempt++;
    const nonce = crypto.randomBytes(16).toString('hex');
    const res = await requestPreflightOnce(preflightUrl, agentToken, {
      deviceId,
      previousInstanceId,
      newInstanceId,
      previousBootFingerprint,
      currentBootFingerprint,
      nonce,
      phase: 'preflight',
      ...(cooldownDelayMs > 0 ? { cooldownDelayMs } : {}),
      ...(supersedeInterruptedRecovery ? { supersedeInterruptedRecovery } : {})
    }, options);

    if (res.outcome === 'ADMITTED') {
      return { ok: true, data: res.data, nonce };
    }
    if (res.outcome === 'TERMINAL_DENY') {
      return { ok: false, reason: res.reason };
    }

    const elapsedMs = Math.max(0, monotonicNow() - startTick);
    const remainingMs = maxWaitMs - elapsedMs;
    if (remainingMs <= 0) {
      return { ok: false, reason: 'GATEWAY_UNAVAILABLE_RECOVERY_DEFERRED', lastTransientReason: res.reason };
    }

    const delayMs = Math.min(remainingMs, backoffSchedule[Math.min(attempt - 1, backoffSchedule.length - 1)]);
    if (logger) {
      logger.log(`[DAEMON][RECOVERY] Transient Gateway preflight status (${res.reason}); retrying in ${Math.round(delayMs)}ms.`);
    }
    await sleeper(delayMs);
  }
}

async function renewRecoveryPreflight(params, options = {}) {
  const {
    gatewayUrl,
    agentToken,
    deviceId,
    previousInstanceId,
    newInstanceId,
    previousBootFingerprint,
    currentBootFingerprint,
    recoveryEpoch
  } = params;

  const preflightUrl = buildPreflightHttpUrl(gatewayUrl);
  const nonce = crypto.randomBytes(16).toString('hex');
  const res = await requestPreflightOnce(preflightUrl, agentToken, {
    deviceId,
    previousInstanceId,
    newInstanceId,
    previousBootFingerprint,
    currentBootFingerprint,
    nonce,
    phase: 'renew',
    recoveryEpoch
  }, options);
  if (res.outcome === 'ADMITTED') {
    return { ok: true, data: res.data, nonce };
  }
  return { ok: false, reason: res.reason, transient: res.outcome === 'TRANSIENT_RETRY' };
}

function buildOwnerRecordV2({ deviceId, instanceId, bootIdentity, daemonProcess, workerProcess = null, recoveryState = null }) {
  return {
    schemaVersion: 2,
    deviceId,
    instanceId,
    daemonPid: daemonProcess.pid,
    startedAt: Date.now(),
    bootIdentity,
    daemonProcess,
    workerProcess,
    recoveryState: recoveryState || {
      recoveredFromInstanceId: null,
      recoveryJournalId: null,
      recoveredAt: null
    }
  };
}

function createBackupDirectories(controlDir, shortInstanceId, backupRootOverride = null, env = process.env) {
  const root = assertSafeBackupRoot(
    backupRootOverride ? path.resolve(backupRootOverride) : resolveBackupRoot(controlDir, env),
    true
  );
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(root, `reboot-recovery-${stamp}-${shortInstanceId}`);
  const backupControlDir = path.join(backupDir, 'agent-control');
  const backupLockDir = path.join(backupDir, 'agent-locks');
  assertPrivateDirectory(backupDir, true);
  assertPrivateDirectory(backupControlDir, true);
  assertPrivateDirectory(backupLockDir, true);
  return { backupDir, backupControlDir, backupLockDir };
}

function sameVolumeMove(srcPath, dstPath, isDirectory = false, renameFn = fs.renameSync) {
  if (!fs.existsSync(srcPath)) return false;
  if (isDirectory) {
    assertPrivateDirectory(srcPath, false);
    if (fs.readdirSync(srcPath).length > 0) {
      throw new Error('NON_EMPTY_IPC_MAILBOX');
    }
  } else {
    assertPrivateFile(srcPath);
  }
  try {
    renameFn(srcPath, dstPath);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      throw new Error('EXDEV_CROSS_VOLUME_UNSUPPORTED');
    }
    throw err;
  }
  if (isDirectory) assertPrivateDirectory(dstPath, false);
  else assertPrivateFile(dstPath);
  return true;
}

function archiveResidualsSameVolume(residuals, backupControlDir, backupLockDir, labelPrefix = '', renameFn = fs.renameSync, onBeforeMove = null) {
  const moved = [];
  const moveFileIfPresent = (src, targetDir) => {
    if (!src || !fs.existsSync(src)) return;
    if (typeof onBeforeMove === 'function') onBeforeMove();
    const base = path.basename(src);
    const dst = path.join(targetDir, labelPrefix ? `${labelPrefix}.${base}` : base);
    if (sameVolumeMove(src, dst, false, renameFn)) {
      moved.push({ from: src, to: dst });
    }
  };

  moveFileIfPresent(residuals.daemonLock, backupControlDir);
  moveFileIfPresent(residuals.control, backupControlDir);
  moveFileIfPresent(residuals.health, backupControlDir);
  moveFileIfPresent(residuals.workerLock, backupLockDir);

  for (const mb of residuals.mailboxes || []) {
    if (!fs.existsSync(mb.full)) continue;
    if (typeof onBeforeMove === 'function') onBeforeMove();
    const dst = path.join(backupControlDir, labelPrefix ? `${labelPrefix}.${mb.name}` : mb.name);
    if (sameVolumeMove(mb.full, dst, true, renameFn)) {
      moved.push({ from: mb.full, to: dst });
    }
  }
  return moved;
}

function cleanupVerifiedDeadPosixSocket(controlDir, deviceHash, controlData, expectedSocketEndpoint, onBeforeUnlink = null) {
  if (process.platform === 'win32') return [];
  const candidates = [];
  if (controlData && controlData.ipcTransport === 'socket' && typeof controlData.ipcEndpoint === 'string' && controlData.ipcEndpoint) {
    candidates.push(controlData.ipcEndpoint);
  }
  if (typeof expectedSocketEndpoint === 'string' && expectedSocketEndpoint) {
    candidates.push(expectedSocketEndpoint);
  }
  const seen = new Set();
  const removed = [];
  const resolvedControlDir = path.resolve(controlDir);
  const expectedSuffix = `-${deviceHash.slice(0, 16)}.sock`;

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    const base = path.basename(resolved);
    if (path.dirname(resolved) !== resolvedControlDir ||
        !/^[a-z0-9_-]{1,64}-[a-f0-9]{16}\.sock$/.test(base) ||
        !base.endsWith(expectedSuffix)) {
      throw new Error('IPC_SOCKET_PATH_INVALID');
    }

    let stat;
    try {
      stat = fs.lstatSync(resolved);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }

    if (stat.isSymbolicLink() || !stat.isSocket() || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      throw new Error('IPC_SOCKET_UNTRUSTED');
    }

    if (typeof onBeforeUnlink === 'function') onBeforeUnlink();
    fs.unlinkSync(resolved);
    removed.push(resolved);
  }
  return removed;
}

function releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent) {
  try {
    if (fs.existsSync(recoveryLockPath) && fs.readFileSync(recoveryLockPath, 'utf8') === recoveryLockContent) {
      fs.unlinkSync(recoveryLockPath);
    }
  } catch {}
}

function validateJournalSchema(journal, expectedDeviceId) {
  if (!journal || typeof journal !== 'object' || Array.isArray(journal)) {
    return { ok: false, reason: 'CORRUPT_RECOVERY_JOURNAL' };
  }
  const validStates = ['PREFLIGHT_VERIFIED', 'ARCHIVING_RESIDUALS', 'ARCHIVED', 'SPAWNING_WORKER', 'COMMITTED', 'FAILED_CLOSED'];
  if (journal.schemaVersion !== 2 || !HEX32_REGEX.test(journal.journalId || '') ||
      !validStates.includes(journal.state) ||
      typeof journal.deviceId !== 'string' || journal.deviceId.toLowerCase() !== expectedDeviceId.toLowerCase() ||
      !HEX32_REGEX.test(journal.previousInstanceId || '') || !HEX32_REGEX.test(journal.newInstanceId || '') ||
      typeof journal.backupDir !== 'string' || !path.isAbsolute(journal.backupDir) ||
      !Number.isSafeInteger(journal.recoveryEpoch) || journal.recoveryEpoch < 1 ||
      typeof journal.recoveryNonce !== 'string') {
    return { ok: false, reason: 'CORRUPT_RECOVERY_JOURNAL' };
  }
  const prevCheck = validateBootIdentitySchema(journal.previousBootIdentity, { requireBootTypeZero: false });
  const targetCheck = validateBootIdentitySchema(journal.targetBootIdentity, { requireBootTypeZero: true });
  if (!prevCheck.valid || !targetCheck.valid) {
    return { ok: false, reason: 'CORRUPT_RECOVERY_JOURNAL_BOOT' };
  }
  const dp = journal.daemonProcess;
  if (!dp || !Number.isInteger(dp.pid) || dp.pid <= 0 || !isValidFileTimeString(dp.creationFileTime)) {
    return { ok: false, reason: 'CORRUPT_RECOVERY_JOURNAL_PROCESS' };
  }
  return { ok: true };
}

function assertRecoveryOwnership(params, stage = 'UNSPECIFIED') {
  const { lifecycleGuard, recoveryLockPath, recoveryLockContent, ownerPath, ownerRecord } = params || {};
  if (lifecycleGuard && typeof lifecycleGuard.isHeld === 'function' && !lifecycleGuard.isHeld()) {
    throw new Error(`LIFECYCLE_GUARD_LOST_${stage}`);
  }
  if (recoveryLockPath && recoveryLockContent) {
    let current = null;
    try {
      current = fs.readFileSync(recoveryLockPath, 'utf8');
    } catch {
      throw new Error(`RECOVERY_LOCK_OWNERSHIP_LOST_${stage}`);
    }
    if (current !== recoveryLockContent) {
      throw new Error(`RECOVERY_LOCK_OWNERSHIP_LOST_${stage}`);
    }
  }
  if (ownerPath && ownerRecord) {
    let currentOwner = null;
    try {
      currentOwner = fs.readFileSync(ownerPath, 'utf8');
    } catch {
      throw new Error(`DAEMON_OWNERSHIP_LOST_${stage}`);
    }
    if (currentOwner !== ownerRecord) {
      throw new Error(`DAEMON_OWNERSHIP_LOST_${stage}`);
    }
  }
}

async function acquireStartupOwnership(params, options = {}) {
  const {
    controlDir,
    lockDir,
    releaseDir,
    backupRoot: paramBackupRoot,
    deviceId,
    deviceHash,
    instanceId,
    gatewayUrl,
    agentToken,
    ipcSocketEndpoint,
    logger
  } = params;

  const resolvedBackupRoot = paramBackupRoot
    ? path.resolve(paramBackupRoot)
    : resolveBackupRoot(controlDir, params.env || process.env);

  if (!options.skipInitialDirPrecheck) {
    try {
      assertPrivateDirectory(controlDir, true);
      assertSafeLockDirectory(lockDir);
    } catch {
      return { ok: false, reason: 'IPC_ACL_INVALID' };
    }
  }

  let curBoot;
  let selfProcess;
  try {
    curBoot = probeWindowsBootIdentity(options);
    const curBootCheck = validateBootIdentitySchema(curBoot, { requireBootTypeZero: true });
    if (!curBootCheck.valid) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', curBootCheck.reason, {
        attemptInstanceId: instanceId
      });
      return { ok: false, reason: curBootCheck.reason };
    }
    selfProcess = probeSelfProcessIdentity(options);
  } catch (err) {
    const reason = err && err.message ? err.message : 'BOOT_OR_PROCESS_IDENTITY_UNAVAILABLE';
    writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason, {
      attemptInstanceId: instanceId,
      ...(curBoot && curBoot.bootEpochFingerprint ? { bootEpochFingerprint: curBoot.bootEpochFingerprint } : {})
    });
    return { ok: false, reason };
  }

  // Acquire OS-backed exclusive lifecycle guard FIRST for BOTH normal and recovery startups.
  // Eliminates all check-then-rename races on existing recovery.lock / daemon.lock.
  const lifecycleGuard = await acquireOsLifecycleGuard({
    controlDir,
    deviceHash,
    releaseDir,
    daemonPid: selfProcess.pid,
    daemonCreationFileTime: selfProcess.creationFileTime,
    watcherExePath: options.watcherExePath
  }, options);

  if (!lifecycleGuard || !lifecycleGuard.ok) {
    const reason = (lifecycleGuard && lifecycleGuard.reason) || 'LIFECYCLE_GUARD_UNAVAILABLE';
    if (!lifecycleGuard || !lifecycleGuard.busy) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason, {
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: instanceId
      });
    }
    return { ok: false, reason };
  }

  const recoveryLockPath = path.join(controlDir, `${deviceHash}.recovery.lock`);
  const journalPath = path.join(controlDir, `${deviceHash}.recovery-journal.json`);
  const recoveryLockPayload = {
    schemaVersion: 2,
    deviceId,
    instanceId,
    bootIdentity: curBoot,
    daemonProcess: selfProcess,
    guardBackend: lifecycleGuard.backend,
    acquiredAt: new Date().toISOString()
  };
  const recoveryLockContent = JSON.stringify(recoveryLockPayload);

  let lockAcquired = false;

  async function abortStartup(reason, diagOpts = {}) {
    const {
      writeDiag = true,
      diagReason = reason,
      diagExtra = undefined,
      releaseRecLock = true
    } = diagOpts;
    if (writeDiag) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', diagReason, {
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        attemptInstanceId: instanceId,
        ...(diagExtra || {})
      });
    }
    if (releaseRecLock && lockAcquired) {
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      lockAcquired = false;
    }
    try {
      await lifecycleGuard.releaseAsync();
    } catch {}
    return { ok: false, reason };
  }

  function assertOwned(stage, extra = {}) {
    assertRecoveryOwnership({
      lifecycleGuard,
      recoveryLockPath,
      recoveryLockContent,
      ...extra
    }, stage);
  }

  try {
    if (!lifecycleGuard.isHeld()) {
      return await abortStartup('LIFECYCLE_GUARD_LOST:ACQUIRE');
    }
    try {
      fs.writeFileSync(recoveryLockPath, recoveryLockContent, { flag: 'wx', mode: 0o600 });
      lockAcquired = true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        return await abortStartup('RECOVERY_LOCK_CREATE_FAILED');
      }
      let existingRaw;
      let existingRecLock;
      try {
        assertPrivateFile(recoveryLockPath);
        existingRaw = fs.readFileSync(recoveryLockPath, 'utf8');
        if (Buffer.byteLength(existingRaw, 'utf8') > 16384) throw new Error('IPC_PAYLOAD_TOO_LARGE');
        existingRecLock = JSON.parse(existingRaw);
      } catch {
        return await abortStartup('CORRUPT_OR_UNTRUSTED_RECOVERY_LOCK');
      }
      if (!existingRecLock || existingRecLock.schemaVersion !== 2 || !existingRecLock.daemonProcess ||
          !existingRecLock.bootIdentity || typeof existingRecLock.deviceId !== 'string' ||
          existingRecLock.deviceId.toLowerCase() !== deviceId.toLowerCase() ||
          !HEX32_REGEX.test(existingRecLock.instanceId || '')) {
        return await abortStartup('CORRUPT_RECOVERY_LOCK');
      }
      const holderClass = classifyProcessIdentity(
        existingRecLock.daemonProcess,
        probeProcessIdentity(existingRecLock.daemonProcess.pid, options)
      );
      if (holderClass.status === 'SAME_PROCESS_STILL_ALIVE') {
        return await abortStartup('RECOVERY_IN_PROGRESS_CONCURRENT_STARTUP', { writeDiag: false });
      }
      if (holderClass.status === 'INDETERMINATE') {
        return await abortStartup('RECOVERY_LOCK_HOLDER_INDETERMINATE', {
          diagReason: `RECOVERY_LOCK_HOLDER_INDETERMINATE:${holderClass.reason}`
        });
      }

      // Holder is verified dead AND we hold the OS-backed exclusive lifecycle guard.
      // Only reclaim if provably safe: confirmed new boot OR verifiable live recovery journal.
      if (!fs.existsSync(journalPath)) {
        const bootVer = verifyConfirmedNewBoot(existingRecLock.bootIdentity, curBoot, options);
        if (!bootVer.confirmedNewBoot) {
          return await abortStartup('UNRECONCILED_RECOVERY_LOCK_SAME_BOOT', {
            diagReason: `UNRECONCILED_RECOVERY_LOCK_SAME_BOOT:${bootVer.reason}`
          });
        }
      } else {
        let existingJournal;
        try {
          existingJournal = readVerifiedJson(journalPath, 65536);
        } catch (jErr) {
          const jReason = jErr && String(jErr.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_RECOVERY_JOURNAL';
          return await abortStartup(jReason);
        }
        const jValid = validateJournalSchema(existingJournal, deviceId);
        if (!jValid.ok) {
          return await abortStartup(jValid.reason);
        }
        if (existingJournal.state === 'FAILED_CLOSED') {
          return await abortStartup('PREVIOUS_RECOVERY_FAILED_CLOSED');
        }
        if (existingJournal.state === 'COMMITTED') {
          return await abortStartup('UNARCHIVED_COMMITTED_RECOVERY_JOURNAL');
        }
        const allowedJournalInstances = new Set([existingJournal.previousInstanceId, existingJournal.newInstanceId]);
        if (!allowedJournalInstances.has(existingRecLock.instanceId)) {
          return await abortStartup('RECOVERY_LOCK_JOURNAL_INSTANCE_MISMATCH');
        }
        const journalProcClass = classifyProcessIdentity(
          existingJournal.daemonProcess,
          probeProcessIdentity(existingJournal.daemonProcess.pid, options)
        );
        if (journalProcClass.status === 'SAME_PROCESS_STILL_ALIVE') {
          return await abortStartup('RECOVERY_DAEMON_STILL_ALIVE', { writeDiag: false });
        }
        if (journalProcClass.status === 'INDETERMINATE') {
          return await abortStartup('RECOVERY_DAEMON_STATUS_INDETERMINATE', {
            diagReason: `RECOVERY_DAEMON_STATUS_INDETERMINATE:${journalProcClass.reason}`
          });
        }
        const crossBootProof = verifyConfirmedNewBoot(existingJournal.previousBootIdentity, curBoot, options);
        if (!crossBootProof.confirmedNewBoot) {
          return await abortStartup(crossBootProof.reason, {
            diagReason: `RECOVERY_JOURNAL_ANCHOR_INVALID:${crossBootProof.reason}`
          });
        }
      }

      // Strictly serialized under OS lifecycle guard: verify raw content unchanged, unlink dead lock,
      // then create our own lock exclusively with O_EXCL ('wx') — never use atomic rename as CAS.
      if (!lifecycleGuard.isHeld()) {
        return await abortStartup('LIFECYCLE_GUARD_LOST:TAKEOVER');
      }
      try {
        if (fs.readFileSync(recoveryLockPath, 'utf8') !== existingRaw) {
          return await abortStartup('RECOVERY_LOCK_CHANGED_DURING_TAKEOVER');
        }
        fs.unlinkSync(recoveryLockPath);
        fs.writeFileSync(recoveryLockPath, recoveryLockContent, { flag: 'wx', mode: 0o600 });
        lockAcquired = true;
      } catch {
        return await abortStartup('RECOVERY_LOCK_RECLAIM_FAILED');
      }
    }

    assertOwned('AFTER_RECOVERY_LOCK_ACQUIRE');
    const residuals = scanResidualArtifacts(controlDir, lockDir, deviceHash);
    if (residuals.unknown.length > 0) {
      return await abortStartup('UNKNOWN_RESIDUAL_ARTIFACT', {
        diagExtra: { files: residuals.unknown.map(f => path.basename(f)) }
      });
    }

    const hasOwnershipOrJournalResidual = !!(residuals.daemonLock || residuals.control || residuals.workerLock || residuals.journal);

    // Case 1: Clean Normal Startup (no ownership locks, no control file, no worker lock, no journal)
    // Historical health record / empty mailbox are strictly verified against Clean Shutdown Evidence.
    if (!hasOwnershipOrJournalResidual) {
      let priorCleanShutdown = null;
      if (residuals.health || residuals.mailboxes.length > 0) {
        const cleanCheck = verifyCleanShutdownState(residuals, deviceId, options);
        if (!cleanCheck.ok) {
          return await abortStartup(cleanCheck.reason, {
            writeDiag: cleanCheck.reason !== 'PRIOR_DAEMON_STILL_ALIVE' && cleanCheck.reason !== 'PRIOR_LEGACY_DAEMON_STILL_ALIVE'
          });
        }
        if (cleanCheck.emptyMailboxToClean) {
          assertOwned('CLEAN_EMPTY_MAILBOX');
          const mb = cleanCheck.emptyMailboxToClean;
          assertPrivateDirectory(mb.full, false);
          if (fs.readdirSync(mb.full).length > 0) {
            return await abortStartup('NON_EMPTY_IPC_MAILBOX');
          }
          fs.rmdirSync(mb.full);
          if (logger) {
            logger.log(`[DAEMON][CLEAN_START] Removed verified empty mailbox from cleanly stopped instance ${cleanCheck.health.instanceId} (${cleanCheck.mode}).`);
          }
        }
        priorCleanShutdown = {
          mode: cleanCheck.mode,
          instanceId: cleanCheck.health.instanceId,
          reason: cleanCheck.health.reason,
          recordedAt: cleanCheck.health.recordedAt
        };
      }

      try {
        assertSafeBackupRoot(resolvedBackupRoot, true);
      } catch {
        return await abortStartup('IPC_ACL_INVALID_BACKUP_DIR');
      }

      assertOwned('NORMAL_CREATE_OWNER');
      const ownerPath = path.join(controlDir, `${deviceHash}.daemon.lock`);
      const ownerRecordObj = buildOwnerRecordV2({
        deviceId,
        instanceId,
        bootIdentity: curBoot,
        daemonProcess: selfProcess
      });
      const ownerRecord = JSON.stringify(ownerRecordObj);
      try {
        fs.writeFileSync(ownerPath, ownerRecord, { flag: 'wx', mode: 0o600 });
      } catch {
        return await abortStartup('DAEMON_LOCK_CONFLICT');
      }
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      lockAcquired = false;
      return {
        ok: true,
        mode: 'NORMAL',
        bootIdentity: curBoot,
        selfProcess,
        ownerPath,
        ownerRecord,
        ownerRecordObj,
        lifecycleGuard,
        priorCleanShutdown
      };
    }

    // Case 2: Interrupted Recovery Journal Resume (never falls through to normal startup)
    if (residuals.journal) {
      let journal;
      try {
        journal = readVerifiedJson(residuals.journal, 65536);
      } catch (err) {
        const reason = err && String(err.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_RECOVERY_JOURNAL';
        return await abortStartup(reason);
      }

      const jValid = validateJournalSchema(journal, deviceId);
      if (!jValid.ok) {
        return await abortStartup(jValid.reason);
      }
      const case2DiagExtra = {
        previousInstanceId: journal.previousInstanceId,
        journalId: journal.journalId
      };
      if (journal.state === 'FAILED_CLOSED') {
        return await abortStartup('PREVIOUS_RECOVERY_FAILED_CLOSED', { diagExtra: case2DiagExtra });
      }
      if (journal.state === 'COMMITTED') {
        return await abortStartup('UNARCHIVED_COMMITTED_RECOVERY_JOURNAL', { diagExtra: case2DiagExtra });
      }

      const prevDaemonClass = classifyProcessIdentity(
        journal.daemonProcess,
        probeProcessIdentity(journal.daemonProcess.pid, options)
      );
      if (prevDaemonClass.status === 'SAME_PROCESS_STILL_ALIVE') {
        return await abortStartup('RECOVERY_DAEMON_STILL_ALIVE', { writeDiag: false });
      }
      if (prevDaemonClass.status === 'INDETERMINATE') {
        return await abortStartup('RECOVERY_DAEMON_STATUS_INDETERMINATE', {
          diagReason: `RECOVERY_DAEMON_STATUS_INDETERMINATE:${prevDaemonClass.reason}`,
          diagExtra: case2DiagExtra
        });
      }

      const sameTargetBoot = journal.targetBootIdentity.bootEpochFingerprint === curBoot.bootEpochFingerprint;
      const rebootedAgain = !sameTargetBoot && verifyConfirmedNewBoot(journal.targetBootIdentity, curBoot, options).confirmedNewBoot;
      if (!sameTargetBoot && !rebootedAgain) {
        return await abortStartup('RECOVERY_JOURNAL_BOOT_MISMATCH', { diagExtra: case2DiagExtra });
      }
      const crossBootCheck = verifyConfirmedNewBoot(journal.previousBootIdentity, curBoot, options);
      if (!crossBootCheck.confirmedNewBoot) {
        return await abortStartup(crossBootCheck.reason, {
          diagReason: `RECOVERY_JOURNAL_ANCHOR_INVALID:${crossBootCheck.reason}`,
          diagExtra: case2DiagExtra
        });
      }

      const backupControlDir = path.join(journal.backupDir, 'agent-control');
      const backupLockDir = path.join(journal.backupDir, 'agent-locks');
      try {
        assertSafeBackupRoot(resolvedBackupRoot, false);
        assertPrivateDirectory(journal.backupDir, false);
        assertPrivateDirectory(backupControlDir, false);
        assertPrivateDirectory(backupLockDir, false);
      } catch {
        return await abortStartup('IPC_ACL_INVALID_BACKUP_DIR', { diagExtra: case2DiagExtra });
      }

      const allowedJournalInstances = new Set([journal.previousInstanceId, journal.newInstanceId]);
      let interruptedControl = null;
      let interruptedWorker = null;
      let existingDaemonLock = null;

      if (residuals.daemonLock) {
        try {
          existingDaemonLock = readVerifiedJson(residuals.daemonLock, 16384);
        } catch (err) {
          const reason = err && String(err.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_OWNERSHIP_RECORD';
          return await abortStartup(reason, { diagExtra: case2DiagExtra });
        }
        const dlCheck = validateSchemaV2DaemonLock(existingDaemonLock, deviceId);
        if (!dlCheck.ok) {
          return await abortStartup(dlCheck.reason, { diagExtra: case2DiagExtra });
        }
        if (!allowedJournalInstances.has(existingDaemonLock.instanceId)) {
          return await abortStartup('JOURNAL_INSTANCE_CONFLICT', { diagExtra: case2DiagExtra });
        }
        const cons = validateResidualConsistency(residuals, deviceId, existingDaemonLock);
        if (!cons.ok) {
          return await abortStartup(cons.reason, { diagExtra: case2DiagExtra });
        }
        interruptedControl = cons.controlData;
        interruptedWorker = cons.workerLockData;
      } else {
        if (residuals.health) assertPrivateFile(residuals.health);
        if (residuals.control) {
          try {
            interruptedControl = readVerifiedJson(residuals.control, 65536);
          } catch (err) {
            const reason = err && String(err.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_OWNERSHIP_RECORD';
            return await abortStartup(reason, { diagExtra: case2DiagExtra });
          }
          if (interruptedControl.schemaVersion !== 2 || !isValidFileTimeString(interruptedControl.daemonCreationFileTime) ||
              typeof interruptedControl.deviceId !== 'string' || interruptedControl.deviceId.toLowerCase() !== deviceId.toLowerCase() ||
              !allowedJournalInstances.has(interruptedControl.instanceId)) {
            return await abortStartup('RESIDUAL_CONTROL_OWNERSHIP_MISMATCH', { diagExtra: case2DiagExtra });
          }
        }
        if (residuals.workerLock) {
          try {
            interruptedWorker = readVerifiedJson(residuals.workerLock, 16384);
          } catch (err) {
            const reason = err && String(err.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_OWNERSHIP_RECORD';
            return await abortStartup(reason, { diagExtra: case2DiagExtra });
          }
          if (interruptedWorker.schemaVersion !== 2 || !isValidFileTimeString(interruptedWorker.creationFileTime) ||
              typeof interruptedWorker.deviceId !== 'string' || interruptedWorker.deviceId.toLowerCase() !== deviceId.toLowerCase() ||
              !Number.isInteger(interruptedWorker.pid) || interruptedWorker.pid <= 0 ||
              (interruptedWorker.daemonInstanceId && !allowedJournalInstances.has(interruptedWorker.daemonInstanceId))) {
            return await abortStartup('RESIDUAL_WORKER_PROCESS_MISMATCH', { diagExtra: case2DiagExtra });
          }
        }
        for (const mb of residuals.mailboxes) {
          assertPrivateDirectory(mb.full, false);
          if (!allowedJournalInstances.has(mb.instanceId)) {
            return await abortStartup('RESIDUAL_MAILBOX_INSTANCE_MISMATCH', { diagExtra: case2DiagExtra });
          }
          if (fs.readdirSync(mb.full).length > 0) {
            return await abortStartup('NON_EMPTY_IPC_MAILBOX', { diagExtra: case2DiagExtra });
          }
        }
      }

      const deadCheck = verifyDeadPriorProcesses(existingDaemonLock, interruptedWorker, interruptedControl, options);
      if (!deadCheck.ok) {
        return await abortStartup(deadCheck.reason, { diagExtra: case2DiagExtra });
      }

      let cooldownDelayMs = 0;
      try {
        cooldownDelayMs = readPersistedCooldownDelayMs(controlDir, deviceHash);
      } catch (err) {
        const reason = err && err.message ? err.message : 'RECOVERY_STATE_UNVERIFIED';
        return await abortStartup(reason, { diagExtra: case2DiagExtra });
      }

      assertOwned('JOURNAL_BEFORE_PREFLIGHT');
      const preflight = await waitForGatewayPreflight({
        gatewayUrl,
        agentToken,
        deviceId,
        deviceHash,
        controlDir,
        previousInstanceId: journal.previousInstanceId,
        newInstanceId: instanceId,
        previousBootFingerprint: journal.previousBootIdentity.bootEpochFingerprint,
        currentBootFingerprint: curBoot.bootEpochFingerprint,
        bootEpochFingerprint: curBoot.bootEpochFingerprint,
        cooldownDelayMs,
        supersedeInterruptedRecovery: sameTargetBoot ? {
          interruptedInstanceId: journal.newInstanceId,
          recoveryEpoch: journal.recoveryEpoch,
          recoveryNonce: journal.recoveryNonce
        } : undefined,
        logger
      }, options);

      if (!preflight.ok) {
        return await abortStartup(preflight.reason, { diagExtra: case2DiagExtra });
      }

      assertOwned('JOURNAL_AFTER_PREFLIGHT');
      const updatedJournal = {
        ...journal,
        state: 'ARCHIVING_RESIDUALS',
        newInstanceId: instanceId,
        targetBootIdentity: curBoot,
        daemonProcess: selfProcess,
        recoveryEpoch: preflight.data.recoveryEpoch,
        recoveryNonce: preflight.nonce,
        resumedAt: new Date().toISOString()
      };
      atomicJson(journalPath, updatedJournal);

      try {
        const archivePrefix = existingDaemonLock && existingDaemonLock.instanceId === journal.newInstanceId
          ? `interrupted-${journal.newInstanceId.slice(0, 8)}`
          : '';
        const movedNow = archiveResidualsSameVolume(
          residuals,
          backupControlDir,
          backupLockDir,
          archivePrefix,
          options.renameSync || fs.renameSync,
          () => assertOwned('JOURNAL_DURING_ARCHIVE')
        );
        cleanupVerifiedDeadPosixSocket(
          controlDir,
          deviceHash,
          interruptedControl,
          ipcSocketEndpoint,
          () => assertOwned('JOURNAL_CLEANUP_DEAD_SOCKET')
        );
        updatedJournal.archivedFiles = [...(journal.archivedFiles || []), ...movedNow];
      } catch (err) {
        const reason = err && err.message ? err.message : 'ARCHIVE_RESIDUALS_FAILED';
        updatedJournal.state = 'FAILED_CLOSED';
        updatedJournal.failureReason = reason;
        atomicJson(journalPath, updatedJournal);
        return await abortStartup(reason, { diagExtra: { ...case2DiagExtra, backupDir: journal.backupDir } });
      }

      assertOwned('JOURNAL_BEFORE_ARCHIVED');
      updatedJournal.state = 'ARCHIVED';
      updatedJournal.recoveryRequired = true;
      atomicJson(journalPath, updatedJournal);

      assertOwned('JOURNAL_BEFORE_OWNER_CREATE');
      const ownerPath = path.join(controlDir, `${deviceHash}.daemon.lock`);
      const ownerRecordObj = buildOwnerRecordV2({
        deviceId,
        instanceId,
        bootIdentity: curBoot,
        daemonProcess: selfProcess,
        recoveryState: {
          recoveredFromInstanceId: journal.previousInstanceId,
          recoveryJournalId: journal.journalId,
          recoveredAt: new Date().toISOString()
        }
      });
      const ownerRecord = JSON.stringify(ownerRecordObj);
      fs.writeFileSync(ownerPath, ownerRecord, { flag: 'wx', mode: 0o600 });

      assertOwned('JOURNAL_BEFORE_SPAWNING_WORKER', { ownerPath, ownerRecord });
      updatedJournal.state = 'SPAWNING_WORKER';
      atomicJson(journalPath, updatedJournal);

      return {
        ok: true,
        mode: 'RECOVERY',
        bootIdentity: curBoot,
        selfProcess,
        ownerPath,
        ownerRecord,
        ownerRecordObj,
        journalPath,
        backupDir: journal.backupDir,
        recoveryLockPath,
        recoveryLockContent,
        lifecycleGuard,
        recoveryAuthorization: {
          recoveryTicket: preflight.data.recoveryTicket,
          recoveryEpoch: preflight.data.recoveryEpoch,
          recoveryNonce: preflight.nonce,
          expiresAt: preflight.data.expiresAt,
          previousInstanceId: journal.previousInstanceId,
          newInstanceId: instanceId,
          previousBootFingerprint: journal.previousBootIdentity.bootEpochFingerprint,
          currentBootFingerprint: curBoot.bootEpochFingerprint
        }
      };
    }

    // Case 3: Cross-Boot Recovery from Residual Ownership Records
    if (!residuals.daemonLock) {
      return await abortStartup('PARTIAL_OR_UNRECONCILED_RESIDUALS');
    }

    let prevDaemonLock;
    try {
      prevDaemonLock = readVerifiedJson(residuals.daemonLock, 16384);
    } catch (err) {
      const reason = err && String(err.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_OWNERSHIP_RECORD';
      return await abortStartup(reason);
    }

    const v2Check = validateSchemaV2DaemonLock(prevDaemonLock, deviceId);
    if (!v2Check.ok) {
      return await abortStartup(v2Check.reason);
    }
    const case3DiagExtra = { previousInstanceId: prevDaemonLock.instanceId };

    let consistency;
    try {
      consistency = validateResidualConsistency(residuals, deviceId, prevDaemonLock);
    } catch (err) {
      const reason = err && err.message ? err.message : 'IPC_ACL_INVALID';
      return await abortStartup(reason, { diagExtra: case3DiagExtra });
    }
    if (!consistency.ok) {
      return await abortStartup(consistency.reason, { diagExtra: case3DiagExtra });
    }

    const newBootCheck = verifyConfirmedNewBoot(prevDaemonLock.bootIdentity, curBoot, options);
    const deadProcCheck = verifyDeadPriorProcesses(prevDaemonLock, consistency.workerLockData, consistency.controlData, options);
    if (!deadProcCheck.ok) {
      return await abortStartup(deadProcCheck.reason, {
        writeDiag: deadProcCheck.reason !== 'PRIOR_DAEMON_STILL_ALIVE' && deadProcCheck.reason !== 'PRIOR_WORKER_STILL_ALIVE',
        diagExtra: case3DiagExtra
      });
    }
    if (!newBootCheck.confirmedNewBoot) {
      return await abortStartup(newBootCheck.reason, { diagExtra: case3DiagExtra });
    }

    // Read persisted cooldown delay (never clears or modifies .session-recovery.json!)
    let cooldownDelayMs = 0;
    try {
      cooldownDelayMs = readPersistedCooldownDelayMs(controlDir, deviceHash);
    } catch (err) {
      const reason = err && err.message ? err.message : 'RECOVERY_STATE_UNVERIFIED';
      return await abortStartup(reason, { diagExtra: case3DiagExtra });
    }

    // Validate/initialize Backup Root with protected DACL BEFORE requesting Gateway preflight
    // or mutating any residual state. Existing unprotected directories fail closed.
    try {
      assertSafeBackupRoot(resolvedBackupRoot, true);
    } catch {
      return await abortStartup('IPC_ACL_INVALID_BACKUP_DIR', {
        diagExtra: { previousInstanceId: prevDaemonLock.instanceId }
      });
    }

    // Request Gateway preflight authorization BEFORE moving or touching any residual locks!
    assertOwned('BEFORE_PREFLIGHT');
    const preflight = await waitForGatewayPreflight({
      gatewayUrl,
      agentToken,
      deviceId,
      deviceHash,
      controlDir,
      previousInstanceId: prevDaemonLock.instanceId,
      newInstanceId: instanceId,
      previousBootFingerprint: prevDaemonLock.bootIdentity.bootEpochFingerprint,
      currentBootFingerprint: curBoot.bootEpochFingerprint,
      bootEpochFingerprint: curBoot.bootEpochFingerprint,
      cooldownDelayMs,
      logger
    }, options);

    if (!preflight.ok) {
      return await abortStartup(preflight.reason, {
        diagExtra: { previousInstanceId: prevDaemonLock.instanceId }
      });
    }

    assertOwned('AFTER_PREFLIGHT');
    let backupDirs;
    try {
      backupDirs = createBackupDirectories(controlDir, prevDaemonLock.instanceId.slice(0, 8), resolvedBackupRoot);
    } catch {
      return await abortStartup('IPC_ACL_INVALID_BACKUP_DIR', {
        diagExtra: { previousInstanceId: prevDaemonLock.instanceId }
      });
    }

    assertOwned('BEFORE_JOURNAL_CREATE');
    const journalId = crypto.randomBytes(16).toString('hex');
    const journal = {
      schemaVersion: 2,
      journalId,
      deviceId,
      state: 'PREFLIGHT_VERIFIED',
      recoveryRequired: true,
      previousInstanceId: prevDaemonLock.instanceId,
      newInstanceId: instanceId,
      previousBootIdentity: prevDaemonLock.bootIdentity,
      targetBootIdentity: curBoot,
      daemonProcess: selfProcess,
      backupDir: backupDirs.backupDir,
      recoveryEpoch: preflight.data.recoveryEpoch,
      recoveryNonce: preflight.nonce,
      archivedFiles: [],
      createdAt: new Date().toISOString()
    };
    atomicJson(journalPath, journal);

    if (options.faultHook) options.faultHook('AFTER_PREFLIGHT_VERIFIED', journal);

    assertOwned('BEFORE_ARCHIVING_RESIDUALS');
    journal.state = 'ARCHIVING_RESIDUALS';
    atomicJson(journalPath, journal);

    if (options.faultHook) options.faultHook('DURING_ARCHIVING_RESIDUALS', journal);

    try {
      journal.archivedFiles = archiveResidualsSameVolume(
        residuals,
        backupDirs.backupControlDir,
        backupDirs.backupLockDir,
        '',
        options.renameSync || fs.renameSync,
        () => assertOwned('DURING_ARCHIVE')
      );
      cleanupVerifiedDeadPosixSocket(
        controlDir,
        deviceHash,
        consistency.controlData,
        ipcSocketEndpoint,
        () => assertOwned('CLEANUP_DEAD_SOCKET')
      );
    } catch (err) {
      const reason = err && err.message ? err.message : 'ARCHIVE_RESIDUALS_FAILED';
      journal.state = 'FAILED_CLOSED';
      journal.failureReason = reason;
      atomicJson(journalPath, journal);
      return await abortStartup(reason, { diagExtra: { ...case3DiagExtra, journalId, backupDir: backupDirs.backupDir } });
    }

    assertOwned('BEFORE_ARCHIVED');
    journal.state = 'ARCHIVED';
    atomicJson(journalPath, journal);

    if (options.faultHook) options.faultHook('AFTER_ARCHIVED', journal);

    assertOwned('BEFORE_OWNER_CREATE');
    const ownerPath = path.join(controlDir, `${deviceHash}.daemon.lock`);
    const ownerRecordObj = buildOwnerRecordV2({
      deviceId,
      instanceId,
      bootIdentity: curBoot,
      daemonProcess: selfProcess,
      recoveryState: {
        recoveredFromInstanceId: prevDaemonLock.instanceId,
        recoveryJournalId: journalId,
        recoveredAt: new Date().toISOString()
      }
    });
    const ownerRecord = JSON.stringify(ownerRecordObj);
    fs.writeFileSync(ownerPath, ownerRecord, { flag: 'wx', mode: 0o600 });

    assertOwned('BEFORE_SPAWNING_WORKER', { ownerPath, ownerRecord });
    journal.state = 'SPAWNING_WORKER';
    atomicJson(journalPath, journal);

    if (options.faultHook) options.faultHook('AFTER_SPAWNING_WORKER', journal);

    return {
      ok: true,
      mode: 'RECOVERY',
      bootIdentity: curBoot,
      selfProcess,
      ownerPath,
      ownerRecord,
      ownerRecordObj,
      journalPath,
      backupDir: backupDirs.backupDir,
      recoveryLockPath,
      recoveryLockContent,
      lifecycleGuard,
      recoveryAuthorization: {
        recoveryTicket: preflight.data.recoveryTicket,
        recoveryEpoch: preflight.data.recoveryEpoch,
        recoveryNonce: preflight.nonce,
        expiresAt: preflight.data.expiresAt,
        previousInstanceId: prevDaemonLock.instanceId,
        newInstanceId: instanceId,
        previousBootFingerprint: prevDaemonLock.bootIdentity.bootEpochFingerprint,
        currentBootFingerprint: curBoot.bootEpochFingerprint
      }
    };
  } catch (err) {
    const reason = err && err.message ? err.message : 'RECOVERY_TRANSACTION_ERROR';
    return await abortStartup(reason);
  }
}

function commitRecoveryJournal(params) {
  const {
    controlDir,
    deviceHash,
    deviceId,
    ownerPath,
    ownerRecord,
    journalPath,
    backupDir,
    recoveryLockPath,
    recoveryLockContent,
    lifecycleGuard,
    sessionId,
    recoveryEpoch
  } = params;

  assertRecoveryOwnership({
    lifecycleGuard,
    recoveryLockPath,
    recoveryLockContent,
    ownerPath,
    ownerRecord
  }, 'BEFORE_COMMIT');

  assertPrivateFile(journalPath);
  const journal = readBoundedJson(journalPath, 65536);
  if (journal.deviceId.toLowerCase() !== deviceId.toLowerCase() || journal.recoveryEpoch !== recoveryEpoch) {
    throw new Error('RECOVERY_JOURNAL_IDENTITY_MISMATCH');
  }
  journal.state = 'COMMITTED';
  journal.recoveryRequired = false;
  journal.committedAt = new Date().toISOString();
  journal.committedSessionId = sessionId;
  atomicJson(journalPath, journal);

  assertRecoveryOwnership({
    lifecycleGuard,
    recoveryLockPath,
    recoveryLockContent,
    ownerPath,
    ownerRecord
  }, 'BEFORE_COMMIT_ARCHIVE');

  const archivedJournalPath = path.join(backupDir, 'recovery-journal.committed.json');
  assertPrivateDirectory(backupDir, false);
  fs.renameSync(journalPath, archivedJournalPath);
  assertPrivateFile(archivedJournalPath);

  releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
  writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'COMMITTED', 'REBOOT_RECOVERY_COMMITTED', {
    journalId: journal.journalId,
    backupDirName: path.basename(backupDir),
    recoveryEpoch,
    ...(journal.previousInstanceId ? { previousInstanceId: journal.previousInstanceId } : {}),
    ...(journal.newInstanceId ? { attemptInstanceId: journal.newInstanceId } : {}),
    ...(journal.targetBootIdentity?.bootEpochFingerprint ? { bootEpochFingerprint: journal.targetBootIdentity.bootEpochFingerprint } : {})
  });
  return { committed: true, archivedJournalPath };
}

function failCloseRecoveryJournal(params, reason) {
  const { journalPath, controlDir, deviceHash, deviceId, recoveryLockPath, recoveryLockContent, backupDir, bootIdentity, recoveryAuthorization } = params;
  let journalMeta = {};
  try {
    if (journalPath && fs.existsSync(journalPath)) {
      const journal = readBoundedJson(journalPath, 65536);
      journal.state = 'FAILED_CLOSED';
      journal.failureReason = reason;
      journal.failedAt = new Date().toISOString();
      atomicJson(journalPath, journal);
      journalMeta = {
        ...(journal.previousInstanceId ? { previousInstanceId: journal.previousInstanceId } : {}),
        ...(journal.newInstanceId ? { attemptInstanceId: journal.newInstanceId } : {}),
        ...(journal.targetBootIdentity?.bootEpochFingerprint ? { bootEpochFingerprint: journal.targetBootIdentity.bootEpochFingerprint } : {})
      };
    }
  } catch {}
  if (recoveryLockPath && recoveryLockContent) {
    releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
  }
  writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason, {
    ...(bootIdentity?.bootEpochFingerprint ? { bootEpochFingerprint: bootIdentity.bootEpochFingerprint } : {}),
    ...(recoveryAuthorization?.previousInstanceId ? { previousInstanceId: recoveryAuthorization.previousInstanceId } : {}),
    ...(recoveryAuthorization?.newInstanceId ? { attemptInstanceId: recoveryAuthorization.newInstanceId } : {}),
    ...journalMeta,
    ...(backupDir ? { backupDirName: path.basename(backupDir) } : {})
  });
}

module.exports = {
  MAX_PREFLIGHT_WAIT_MS,
  resolveBackupRoot,
  defaultBackupRoot,
  resolveServiceDirectories,
  assertSafeBackupRoot,
  assertSafeLockDirectory,
  assertRecoveryOwnership,
  verifyCleanShutdownState,
  buildPreflightHttpUrl,
  buildDiagnosticPath,
  writeRecoveryDiagnostic,
  readPersistedCooldownDelayMs,
  scanResidualArtifacts,
  validateSchemaV2DaemonLock,
  acquireStartupOwnership,
  renewRecoveryPreflight,
  commitRecoveryJournal,
  failCloseRecoveryJournal,
  releaseOwnRecoveryLock
};
