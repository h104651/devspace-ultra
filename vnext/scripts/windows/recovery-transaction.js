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

const MAX_PREFLIGHT_WAIT_MS = 120_000;
const MAX_SESSION_RECOVERY_COOLDOWN_MS = 300_000;
const HEX32_REGEX = /^[a-f0-9]{32}$/;

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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

function defaultBackupRoot(controlDir) {
  if (process.env.DEVSPACE_AGENT_BACKUP_DIR) {
    return path.resolve(process.env.DEVSPACE_AGENT_BACKUP_DIR);
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(path.resolve(process.env.LOCALAPPDATA), 'devspace-ultra-backups');
  }
  return path.join(path.dirname(controlDir), 'devspace-ultra-backups');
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
      name === `${deviceHash}.recovery-diagnostic.json`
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

function createBackupDirectories(controlDir, shortInstanceId) {
  const root = defaultBackupRoot(controlDir);
  assertPrivateDirectory(root, true);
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

function archiveResidualsSameVolume(residuals, backupControlDir, backupLockDir, labelPrefix = '', renameFn = fs.renameSync) {
  const moved = [];
  const moveFileIfPresent = (src, targetDir) => {
    if (!src || !fs.existsSync(src)) return;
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
    const dst = path.join(backupControlDir, labelPrefix ? `${labelPrefix}.${mb.name}` : mb.name);
    if (sameVolumeMove(mb.full, dst, true, renameFn)) {
      moved.push({ from: mb.full, to: dst });
    }
  }
  return moved;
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

async function acquireStartupOwnership(params, options = {}) {
  const {
    controlDir,
    lockDir,
    deviceId,
    deviceHash,
    instanceId,
    gatewayUrl,
    agentToken,
    logger
  } = params;

  try {
    assertPrivateDirectory(controlDir, true);
    assertSafeLockDirectory(lockDir);
  } catch {
    return { ok: false, reason: 'IPC_ACL_INVALID' };
  }

  let curBoot;
  let selfProcess;
  try {
    curBoot = probeWindowsBootIdentity(options);
    const curBootCheck = validateBootIdentitySchema(curBoot, { requireBootTypeZero: true });
    if (!curBootCheck.valid) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', curBootCheck.reason);
      return { ok: false, reason: curBootCheck.reason };
    }
    selfProcess = probeSelfProcessIdentity(options);
  } catch (err) {
    const reason = err && err.message ? err.message : 'BOOT_OR_PROCESS_IDENTITY_UNAVAILABLE';
    writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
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
    acquiredAt: new Date().toISOString()
  };
  const recoveryLockContent = JSON.stringify(recoveryLockPayload);

  let lockAcquired = false;
  try {
    fs.writeFileSync(recoveryLockPath, recoveryLockContent, { flag: 'wx', mode: 0o600 });
    lockAcquired = true;
  } catch (err) {
    if (!err || err.code !== 'EEXIST') {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'RECOVERY_LOCK_CREATE_FAILED');
      return { ok: false, reason: 'RECOVERY_LOCK_CREATE_FAILED' };
    }
    let existingRecLock;
    try {
      existingRecLock = readVerifiedJson(recoveryLockPath, 16384);
    } catch {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'CORRUPT_OR_UNTRUSTED_RECOVERY_LOCK');
      return { ok: false, reason: 'CORRUPT_OR_UNTRUSTED_RECOVERY_LOCK' };
    }
    if (!existingRecLock || existingRecLock.schemaVersion !== 2 || !existingRecLock.daemonProcess ||
        !existingRecLock.bootIdentity || typeof existingRecLock.deviceId !== 'string' ||
        existingRecLock.deviceId.toLowerCase() !== deviceId.toLowerCase()) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'CORRUPT_RECOVERY_LOCK');
      return { ok: false, reason: 'CORRUPT_RECOVERY_LOCK' };
    }
    const holderClass = classifyProcessIdentity(
      existingRecLock.daemonProcess,
      probeProcessIdentity(existingRecLock.daemonProcess.pid, options)
    );
    if (holderClass.status === 'SAME_PROCESS_STILL_ALIVE') {
      return { ok: false, reason: 'RECOVERY_IN_PROGRESS_CONCURRENT_STARTUP' };
    }
    if (holderClass.status === 'INDETERMINATE') {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', `RECOVERY_LOCK_HOLDER_INDETERMINATE:${holderClass.reason}`);
      return { ok: false, reason: 'RECOVERY_LOCK_HOLDER_INDETERMINATE' };
    }
    // Holder is dead. Only safe to reclaim if resuming a verifiable recovery journal OR stale pre-journal lock on a new boot.
    if (!fs.existsSync(journalPath)) {
      const bootVer = verifyConfirmedNewBoot(existingRecLock.bootIdentity, curBoot, options);
      if (!bootVer.confirmedNewBoot) {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', `UNRECONCILED_RECOVERY_LOCK_SAME_BOOT:${bootVer.reason}`);
        return { ok: false, reason: 'UNRECONCILED_RECOVERY_LOCK_SAME_BOOT' };
      }
      try {
        atomicJson(recoveryLockPath, recoveryLockPayload);
        lockAcquired = true;
      } catch {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'RECOVERY_LOCK_RECLAIM_FAILED');
        return { ok: false, reason: 'RECOVERY_LOCK_RECLAIM_FAILED' };
      }
    } else {
      try {
        atomicJson(recoveryLockPath, recoveryLockPayload);
        lockAcquired = true;
      } catch {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'RECOVERY_LOCK_RECLAIM_FAILED');
        return { ok: false, reason: 'RECOVERY_LOCK_RECLAIM_FAILED' };
      }
    }
  }

  try {
    const residuals = scanResidualArtifacts(controlDir, lockDir, deviceHash);
    if (residuals.unknown.length > 0) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'UNKNOWN_RESIDUAL_ARTIFACT', {
        files: residuals.unknown.map(f => path.basename(f))
      });
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason: 'UNKNOWN_RESIDUAL_ARTIFACT' };
    }

    const hasAnyResidual = !!(residuals.daemonLock || residuals.control || residuals.health || residuals.workerLock || residuals.journal || residuals.mailboxes.length > 0);

    // Case 1: Clean Normal Startup (zero residuals, zero journal)
    if (!hasAnyResidual) {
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
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'DAEMON_LOCK_CONFLICT');
        return { ok: false, reason: 'DAEMON_LOCK_CONFLICT' };
      }
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return {
        ok: true,
        mode: 'NORMAL',
        bootIdentity: curBoot,
        selfProcess,
        ownerPath,
        ownerRecord,
        ownerRecordObj
      };
    }

    // Case 2: Interrupted Recovery Journal Resume (never falls through to normal startup)
    if (residuals.journal) {
      let journal;
      try {
        journal = readVerifiedJson(residuals.journal, 65536);
      } catch (err) {
        const reason = err && String(err.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_RECOVERY_JOURNAL';
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason };
      }

      const jValid = validateJournalSchema(journal, deviceId);
      if (!jValid.ok) {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', jValid.reason);
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: jValid.reason };
      }
      if (journal.state === 'FAILED_CLOSED') {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'PREVIOUS_RECOVERY_FAILED_CLOSED');
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: 'PREVIOUS_RECOVERY_FAILED_CLOSED' };
      }
      if (journal.state === 'COMMITTED') {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'UNARCHIVED_COMMITTED_RECOVERY_JOURNAL');
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: 'UNARCHIVED_COMMITTED_RECOVERY_JOURNAL' };
      }

      const prevDaemonClass = classifyProcessIdentity(
        journal.daemonProcess,
        probeProcessIdentity(journal.daemonProcess.pid, options)
      );
      if (prevDaemonClass.status === 'SAME_PROCESS_STILL_ALIVE') {
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: 'RECOVERY_DAEMON_STILL_ALIVE' };
      }
      if (prevDaemonClass.status === 'INDETERMINATE') {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', `RECOVERY_DAEMON_STATUS_INDETERMINATE:${prevDaemonClass.reason}`);
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: 'RECOVERY_DAEMON_STATUS_INDETERMINATE' };
      }

      const sameTargetBoot = journal.targetBootIdentity.bootEpochFingerprint === curBoot.bootEpochFingerprint;
      const rebootedAgain = !sameTargetBoot && verifyConfirmedNewBoot(journal.targetBootIdentity, curBoot, options).confirmedNewBoot;
      if (!sameTargetBoot && !rebootedAgain) {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'RECOVERY_JOURNAL_BOOT_MISMATCH');
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: 'RECOVERY_JOURNAL_BOOT_MISMATCH' };
      }
      const crossBootCheck = verifyConfirmedNewBoot(journal.previousBootIdentity, curBoot, options);
      if (!crossBootCheck.confirmedNewBoot) {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', `RECOVERY_JOURNAL_ANCHOR_INVALID:${crossBootCheck.reason}`);
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: crossBootCheck.reason };
      }

      const backupControlDir = path.join(journal.backupDir, 'agent-control');
      const backupLockDir = path.join(journal.backupDir, 'agent-locks');
      try {
        assertPrivateDirectory(journal.backupDir, false);
        assertPrivateDirectory(backupControlDir, false);
        assertPrivateDirectory(backupLockDir, false);
      } catch {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'IPC_ACL_INVALID_BACKUP_DIR');
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: 'IPC_ACL_INVALID_BACKUP_DIR' };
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
          writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
          releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
          return { ok: false, reason };
        }
        const dlCheck = validateSchemaV2DaemonLock(existingDaemonLock, deviceId);
        if (!dlCheck.ok) {
          writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', dlCheck.reason);
          releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
          return { ok: false, reason: dlCheck.reason };
        }
        if (!allowedJournalInstances.has(existingDaemonLock.instanceId)) {
          writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'JOURNAL_INSTANCE_CONFLICT');
          releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
          return { ok: false, reason: 'JOURNAL_INSTANCE_CONFLICT' };
        }
        const cons = validateResidualConsistency(residuals, deviceId, existingDaemonLock);
        if (!cons.ok) {
          writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', cons.reason);
          releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
          return { ok: false, reason: cons.reason };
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
            writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
            releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
            return { ok: false, reason };
          }
          if (interruptedControl.schemaVersion !== 2 || !isValidFileTimeString(interruptedControl.daemonCreationFileTime) ||
              typeof interruptedControl.deviceId !== 'string' || interruptedControl.deviceId.toLowerCase() !== deviceId.toLowerCase() ||
              !allowedJournalInstances.has(interruptedControl.instanceId)) {
            writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'RESIDUAL_CONTROL_OWNERSHIP_MISMATCH');
            releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
            return { ok: false, reason: 'RESIDUAL_CONTROL_OWNERSHIP_MISMATCH' };
          }
        }
        if (residuals.workerLock) {
          try {
            interruptedWorker = readVerifiedJson(residuals.workerLock, 16384);
          } catch (err) {
            const reason = err && String(err.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_OWNERSHIP_RECORD';
            writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
            releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
            return { ok: false, reason };
          }
          if (interruptedWorker.schemaVersion !== 2 || !isValidFileTimeString(interruptedWorker.creationFileTime) ||
              typeof interruptedWorker.deviceId !== 'string' || interruptedWorker.deviceId.toLowerCase() !== deviceId.toLowerCase() ||
              !Number.isInteger(interruptedWorker.pid) || interruptedWorker.pid <= 0 ||
              (interruptedWorker.daemonInstanceId && !allowedJournalInstances.has(interruptedWorker.daemonInstanceId))) {
            writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'RESIDUAL_WORKER_PROCESS_MISMATCH');
            releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
            return { ok: false, reason: 'RESIDUAL_WORKER_PROCESS_MISMATCH' };
          }
        }
        for (const mb of residuals.mailboxes) {
          assertPrivateDirectory(mb.full, false);
          if (!allowedJournalInstances.has(mb.instanceId)) {
            writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'RESIDUAL_MAILBOX_INSTANCE_MISMATCH');
            releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
            return { ok: false, reason: 'RESIDUAL_MAILBOX_INSTANCE_MISMATCH' };
          }
          if (fs.readdirSync(mb.full).length > 0) {
            writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'NON_EMPTY_IPC_MAILBOX');
            releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
            return { ok: false, reason: 'NON_EMPTY_IPC_MAILBOX' };
          }
        }
      }

      const deadCheck = verifyDeadPriorProcesses(existingDaemonLock, interruptedWorker, interruptedControl, options);
      if (!deadCheck.ok) {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', deadCheck.reason);
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: deadCheck.reason };
      }

      let cooldownDelayMs = 0;
      try {
        cooldownDelayMs = readPersistedCooldownDelayMs(controlDir, deviceHash);
      } catch (err) {
        const reason = err && err.message ? err.message : 'RECOVERY_STATE_UNVERIFIED';
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason };
      }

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
        cooldownDelayMs,
        supersedeInterruptedRecovery: sameTargetBoot ? {
          interruptedInstanceId: journal.newInstanceId,
          recoveryEpoch: journal.recoveryEpoch,
          recoveryNonce: journal.recoveryNonce
        } : undefined,
        logger
      }, options);

      if (!preflight.ok) {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', preflight.reason, {
          journalId: journal.journalId
        });
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason: preflight.reason };
      }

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
        const movedNow = archiveResidualsSameVolume(residuals, backupControlDir, backupLockDir, archivePrefix, options.renameSync || fs.renameSync);
        updatedJournal.archivedFiles = [...(journal.archivedFiles || []), ...movedNow];
      } catch (err) {
        const reason = err && err.message ? err.message : 'ARCHIVE_RESIDUALS_FAILED';
        updatedJournal.state = 'FAILED_CLOSED';
        updatedJournal.failureReason = reason;
        atomicJson(journalPath, updatedJournal);
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason, { backupDir: journal.backupDir });
        releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
        return { ok: false, reason };
      }

      updatedJournal.state = 'ARCHIVED';
      updatedJournal.recoveryRequired = true;
      atomicJson(journalPath, updatedJournal);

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
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'PARTIAL_OR_UNRECONCILED_RESIDUALS');
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason: 'PARTIAL_OR_UNRECONCILED_RESIDUALS' };
    }

    let prevDaemonLock;
    try {
      prevDaemonLock = readVerifiedJson(residuals.daemonLock, 16384);
    } catch (err) {
      const reason = err && String(err.message || '').includes('IPC_ACL') ? 'IPC_ACL_INVALID' : 'CORRUPT_OWNERSHIP_RECORD';
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason };
    }

    const v2Check = validateSchemaV2DaemonLock(prevDaemonLock, deviceId);
    if (!v2Check.ok) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', v2Check.reason);
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason: v2Check.reason };
    }

    let consistency;
    try {
      consistency = validateResidualConsistency(residuals, deviceId, prevDaemonLock);
    } catch (err) {
      const reason = err && err.message ? err.message : 'IPC_ACL_INVALID';
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason };
    }
    if (!consistency.ok) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', consistency.reason);
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason: consistency.reason };
    }

    const newBootCheck = verifyConfirmedNewBoot(prevDaemonLock.bootIdentity, curBoot, options);
    const deadProcCheck = verifyDeadPriorProcesses(prevDaemonLock, consistency.workerLockData, consistency.controlData, options);
    if (!deadProcCheck.ok) {
      if (deadProcCheck.reason !== 'PRIOR_DAEMON_STILL_ALIVE' && deadProcCheck.reason !== 'PRIOR_WORKER_STILL_ALIVE') {
        writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', deadProcCheck.reason);
      }
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason: deadProcCheck.reason };
    }
    if (!newBootCheck.confirmedNewBoot) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', newBootCheck.reason);
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason: newBootCheck.reason };
    }

    // Read persisted cooldown delay (never clears or modifies .session-recovery.json!)
    let cooldownDelayMs = 0;
    try {
      cooldownDelayMs = readPersistedCooldownDelayMs(controlDir, deviceHash);
    } catch (err) {
      const reason = err && err.message ? err.message : 'RECOVERY_STATE_UNVERIFIED';
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason };
    }

    // Request Gateway preflight authorization BEFORE moving or touching any residual locks!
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
      cooldownDelayMs,
      logger
    }, options);

    if (!preflight.ok) {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', preflight.reason);
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason: preflight.reason };
    }

    let backupDirs;
    try {
      backupDirs = createBackupDirectories(controlDir, prevDaemonLock.instanceId.slice(0, 8));
    } catch {
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', 'IPC_ACL_INVALID_BACKUP_DIR');
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason: 'IPC_ACL_INVALID_BACKUP_DIR' };
    }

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

    journal.state = 'ARCHIVING_RESIDUALS';
    atomicJson(journalPath, journal);

    if (options.faultHook) options.faultHook('DURING_ARCHIVING_RESIDUALS', journal);

    try {
      journal.archivedFiles = archiveResidualsSameVolume(residuals, backupDirs.backupControlDir, backupDirs.backupLockDir, '', options.renameSync || fs.renameSync);
    } catch (err) {
      const reason = err && err.message ? err.message : 'ARCHIVE_RESIDUALS_FAILED';
      journal.state = 'FAILED_CLOSED';
      journal.failureReason = reason;
      atomicJson(journalPath, journal);
      writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason, { backupDir: backupDirs.backupDir });
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
      return { ok: false, reason };
    }

    journal.state = 'ARCHIVED';
    atomicJson(journalPath, journal);

    if (options.faultHook) options.faultHook('AFTER_ARCHIVED', journal);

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
    if (lockAcquired) {
      releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
    }
    const reason = err && err.message ? err.message : 'RECOVERY_TRANSACTION_ERROR';
    writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason);
    return { ok: false, reason };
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
    sessionId,
    recoveryEpoch
  } = params;

  if (!fs.existsSync(ownerPath) || fs.readFileSync(ownerPath, 'utf8') !== ownerRecord) {
    throw new Error('DAEMON_OWNERSHIP_LOST_BEFORE_COMMIT');
  }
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

  const archivedJournalPath = path.join(backupDir, 'recovery-journal.committed.json');
  assertPrivateDirectory(backupDir, false);
  fs.renameSync(journalPath, archivedJournalPath);
  assertPrivateFile(archivedJournalPath);

  releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
  writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'COMMITTED', 'REBOOT_RECOVERY_COMMITTED', {
    journalId: journal.journalId,
    backupDirName: path.basename(backupDir),
    recoveryEpoch
  });
  return { committed: true, archivedJournalPath };
}

function failCloseRecoveryJournal(params, reason) {
  const { journalPath, controlDir, deviceHash, deviceId, recoveryLockPath, recoveryLockContent, backupDir } = params;
  try {
    if (journalPath && fs.existsSync(journalPath)) {
      const journal = readBoundedJson(journalPath, 65536);
      journal.state = 'FAILED_CLOSED';
      journal.failureReason = reason;
      journal.failedAt = new Date().toISOString();
      atomicJson(journalPath, journal);
    }
  } catch {}
  if (recoveryLockPath && recoveryLockContent) {
    releaseOwnRecoveryLock(recoveryLockPath, recoveryLockContent);
  }
  writeRecoveryDiagnostic(controlDir, deviceHash, deviceId, 'FAIL_CLOSED', reason, {
    ...(backupDir ? { backupDirName: path.basename(backupDir) } : {})
  });
}

module.exports = {
  MAX_PREFLIGHT_WAIT_MS,
  assertSafeLockDirectory,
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
