const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { resolveConfiguration, resolveIdentity } = require('./service-config');
const { assertPrivateDirectory, assertPrivateFile, atomicJson, readBoundedJson } = require('./ipc-security');
const { probeWindowsBootIdentity } = require('./windows-boot-identity');

const ALERT_AFTER_MS = 300_000;
const MAX_CLOCK_SKEW_MS = 300_000;
const HEX32_REGEX = /^[a-f0-9]{32}$/;
const HEX64_REGEX = /^[a-f0-9]{64}$/;
const REASON_REGEX = /^[A-Z0-9_.:-]{1,120}$/;
const TERMINAL = new Set(['FAIL_CLOSED', 'CIRCUIT_BREAKER', 'STOPPED_UNCLEAN']);
const BAD_STATES = new Set(['PENDING', 'ALERT']);

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  const left = path.resolve(a), right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function validateHistoricalHealth(historical, context, now) {
  if (!historical || typeof historical !== 'object' || Array.isArray(historical)) return null;
  if (historical.deviceId !== undefined &&
      (typeof historical.deviceId !== 'string' || historical.deviceId.toLowerCase() !== String(context.deviceId || '').toLowerCase())) {
    return null;
  }
  if (historical.instanceId !== undefined && (typeof historical.instanceId !== 'string' || !HEX32_REGEX.test(historical.instanceId))) {
    return null;
  }
  if (historical.recordedAt !== undefined) {
    const histMs = Date.parse(historical.recordedAt);
    if (!Number.isFinite(histMs) || histMs > now + MAX_CLOCK_SKEW_MS) return null;
  }
  return historical;
}

function validateRecoveryDiagnostic(recDiag, status, context, historical, previous, now) {
  if (!recDiag || typeof recDiag !== 'object' || Array.isArray(recDiag)) return null;
  if (!['RECOVERY_PENDING_GATEWAY', 'FAIL_CLOSED', 'COMMITTED'].includes(recDiag.state)) return null;
  if (typeof recDiag.reason !== 'string' || !REASON_REGEX.test(recDiag.reason)) return null;
  if (recDiag.deviceId !== undefined &&
      (typeof recDiag.deviceId !== 'string' || recDiag.deviceId.toLowerCase() !== String(context.deviceId || '').toLowerCase())) {
    return null;
  }

  let recMs = null;
  if (recDiag.recordedAt !== undefined) {
    recMs = Date.parse(recDiag.recordedAt);
    if (!Number.isFinite(recMs) || recMs > now + MAX_CLOCK_SKEW_MS) return null;
  } else if (context.requireAttemptCorrelation) {
    return null;
  }

  if (context.requireAttemptCorrelation && typeof recDiag.deviceId !== 'string') {
    return null;
  }

  if (recDiag.bootEpochFingerprint !== undefined) {
    if (typeof recDiag.bootEpochFingerprint !== 'string' || !HEX64_REGEX.test(recDiag.bootEpochFingerprint)) return null;
    if (context.currentBootEpochFingerprint && recDiag.bootEpochFingerprint !== context.currentBootEpochFingerprint) return null;
  }
  if (context.requireCurrentBootMatch) {
    if (!context.currentBootEpochFingerprint || !recDiag.bootEpochFingerprint || recDiag.bootEpochFingerprint !== context.currentBootEpochFingerprint) {
      return null;
    }
  }

  const attemptId = recDiag.attemptInstanceId || recDiag.newInstanceId;
  if (recDiag.attemptInstanceId !== undefined && (typeof recDiag.attemptInstanceId !== 'string' || !HEX32_REGEX.test(recDiag.attemptInstanceId))) return null;
  if (recDiag.newInstanceId !== undefined && (typeof recDiag.newInstanceId !== 'string' || !HEX32_REGEX.test(recDiag.newInstanceId))) return null;
  if (recDiag.previousInstanceId !== undefined && (typeof recDiag.previousInstanceId !== 'string' || !HEX32_REGEX.test(recDiag.previousInstanceId))) return null;

  const recCtx = status && status.recoveryContext && typeof status.recoveryContext === 'object' && !Array.isArray(status.recoveryContext)
    ? status.recoveryContext
    : null;
  const expectedAttemptId = context.expectedAttemptInstanceId ||
    (recCtx && typeof recCtx.expectedAttemptInstanceId === 'string' ? recCtx.expectedAttemptInstanceId : undefined);
  if (expectedAttemptId !== undefined) {
    if (typeof expectedAttemptId !== 'string' || !HEX32_REGEX.test(expectedAttemptId)) return null;
    if (attemptId !== expectedAttemptId) return null;
  }

  const expectedRecBoot = context.expectedRecoveryBootFingerprint ||
    (recCtx && typeof recCtx.bootEpochFingerprint === 'string' ? recCtx.bootEpochFingerprint : undefined);
  if (expectedRecBoot !== undefined) {
    if (typeof expectedRecBoot !== 'string' || !HEX64_REGEX.test(expectedRecBoot)) return null;
    if (context.currentBootEpochFingerprint && expectedRecBoot !== context.currentBootEpochFingerprint) return null;
    if (!recDiag.bootEpochFingerprint || recDiag.bootEpochFingerprint !== expectedRecBoot) return null;
  }

  const rawRecStartedAt = context.recoveryStartedAt !== undefined
    ? context.recoveryStartedAt
    : (recCtx ? recCtx.startedAt : undefined);
  if (rawRecStartedAt !== undefined) {
    if (!Number.isFinite(rawRecStartedAt) || rawRecStartedAt <= 0 || rawRecStartedAt > now + MAX_CLOCK_SKEW_MS) return null;
    if (recMs === null || recMs < rawRecStartedAt) return null;
  }

  const ownerCtx = status && status.ownerContext;
  const expectedPrevId = context.expectedPreviousInstanceId ||
    (recCtx && typeof recCtx.expectedPreviousInstanceId === 'string' ? recCtx.expectedPreviousInstanceId : undefined);
  const anchorOwnerId = expectedPrevId || (ownerCtx && ownerCtx.instanceId);
  if (context.requireAttemptCorrelation && ['FAIL_CLOSED', 'RECOVERY_PENDING_GATEWAY'].includes(recDiag.state)) {
    if (!attemptId) return null;
    // Require a verified Attempt Anchor; never accept another attempt solely via matching previousInstanceId.
    if (!expectedAttemptId || !HEX32_REGEX.test(expectedAttemptId) || attemptId !== expectedAttemptId) return null;
    if (!recDiag.previousInstanceId) return null;
    if (expectedPrevId && (!HEX32_REGEX.test(expectedPrevId) || recDiag.previousInstanceId !== expectedPrevId)) return null;
    if (!expectedPrevId && ownerCtx && ownerCtx.instanceId &&
        recDiag.previousInstanceId !== ownerCtx.instanceId && attemptId !== ownerCtx.instanceId) {
      return null;
    }
    if (!anchorOwnerId) return null;
    if (context.requireRecoveryContextMeta || recCtx) {
      if (!expectedRecBoot || !HEX64_REGEX.test(expectedRecBoot)) return null;
      if (!Number.isFinite(rawRecStartedAt) || rawRecStartedAt <= 0 || rawRecStartedAt > now + MAX_CLOCK_SKEW_MS) return null;
    }
  }
  if (ownerCtx && ownerCtx.instanceId && recDiag.previousInstanceId &&
      recDiag.previousInstanceId !== ownerCtx.instanceId && attemptId !== ownerCtx.instanceId) {
    return null;
  }

  if (recMs !== null) {
    if (ownerCtx && Number.isFinite(ownerCtx.startedAt) && recMs < ownerCtx.startedAt && attemptId !== ownerCtx.instanceId) {
      return null;
    }
    if (historical && historical.recordedAt) {
      const histMs = Date.parse(historical.recordedAt);
      if (Number.isFinite(histMs) && histMs > recMs && (!historical.instanceId || !attemptId || historical.instanceId !== attemptId)) {
        return null;
      }
    }
    if (previous && previous.phase === 'HEALTHY' && previous.recordedAt) {
      const prevMs = Date.parse(previous.recordedAt);
      if (Number.isFinite(prevMs) && prevMs > recMs) return null;
    }
  }

  return recDiag;
}

// Pure diagnostic decision. No stop/start/repair, token handling, or task execution.
function classifyHealth(status, context, ownerExists, previous, now) {
  let reason = 'STATUS_UNVERIFIED';
  if (status?.ok === true) {
    const identity = status.deviceId === context.deviceId &&
      samePath(status.releaseDir, context.releaseDir) && samePath(status.configDir, context.configDir) &&
      Number.isSafeInteger(status.daemonPid) && status.daemonPid > 0;
    if (identity && status.isTerminating === false && Number.isSafeInteger(status.agentPid) && status.agentPid > 0 &&
        status.lockExists === true && status.lockOwnerPid === status.agentPid &&
        status.gatewayConnection?.state === 'HEARTBEAT_ACK' && status.gatewayConnection.recentAck === true &&
        Number.isFinite(status.gatewayConnection.ageMs) && status.gatewayConnection.ageMs >= 0 && status.gatewayConnection.ageMs <= 45_000) {
      return { phase: 'HEALTHY', reason: 'RECENT_GATEWAY_ACK', firstUnhealthyAt: null };
    }
    reason = identity ? 'GATEWAY_OR_WORKER_UNVERIFIED' : 'SERVICE_IDENTITY_MISMATCH';
  } else {
    const historical = validateHistoricalHealth(status && status.lastKnownHealth, context, now);
    const recDiag = validateRecoveryDiagnostic(status && status.recoveryDiagnostic, status, context, historical, previous, now);
    const errText = typeof status?.error === 'string' ? status.error : '';

    if (errText.startsWith('CONTROL_NOT_FOUND:')) {
      if (!ownerExists && historical?.phase === 'STOPPED' && historical.reason === 'OPERATOR_STOP') {
        return { phase: 'EXPECTED_STOP', reason: 'OPERATOR_STOP', firstUnhealthyAt: null };
      }
      if (recDiag?.state === 'RECOVERY_PENDING_GATEWAY') {
        const firstPending = BAD_STATES.has(previous?.phase) && Number.isSafeInteger(previous.firstUnhealthyAt) &&
          previous.firstUnhealthyAt > 0 && previous.firstUnhealthyAt <= now ? previous.firstUnhealthyAt : now;
        return { phase: now - firstPending >= ALERT_AFTER_MS ? 'ALERT' : 'PENDING', reason: 'RECOVERY_PENDING_GATEWAY', firstUnhealthyAt: firstPending };
      }
      if (recDiag?.state === 'FAIL_CLOSED') {
        return { phase: 'ALERT', reason: recDiag.reason || 'RECOVERY_FAIL_CLOSED', firstUnhealthyAt: now };
      }
      if (TERMINAL.has(historical?.phase)) {
        return { phase: 'ALERT', reason: historical.phase, firstUnhealthyAt: now };
      }
      reason = ownerExists ? 'UNRECONCILED_DAEMON_OWNER' : 'DAEMON_UNAVAILABLE';
    } else if (errText.startsWith('IPC_OWNER_NOT_LIVE:')) {
      if (recDiag?.state === 'FAIL_CLOSED') {
        return { phase: 'ALERT', reason: recDiag.reason || 'RECOVERY_FAIL_CLOSED', firstUnhealthyAt: now };
      }
      if (recDiag?.state === 'RECOVERY_PENDING_GATEWAY') {
        const firstPending = BAD_STATES.has(previous?.phase) && Number.isSafeInteger(previous.firstUnhealthyAt) &&
          previous.firstUnhealthyAt > 0 && previous.firstUnhealthyAt <= now ? previous.firstUnhealthyAt : now;
        return { phase: now - firstPending >= ALERT_AFTER_MS ? 'ALERT' : 'PENDING', reason: 'RECOVERY_PENDING_GATEWAY', firstUnhealthyAt: firstPending };
      }
      if (TERMINAL.has(historical?.phase)) {
        return { phase: 'ALERT', reason: historical.reason || historical.phase, firstUnhealthyAt: now };
      }
      reason = 'IPC_OWNER_NOT_LIVE';
    }
  }
  const first = BAD_STATES.has(previous?.phase) && Number.isSafeInteger(previous.firstUnhealthyAt) &&
    previous.firstUnhealthyAt > 0 && previous.firstUnhealthyAt <= now ? previous.firstUnhealthyAt : now;
  return { phase: now - first >= ALERT_AFTER_MS ? 'ALERT' : 'PENDING', reason, firstUnhealthyAt: first };
}

function run() {
  const cfg = resolveConfiguration([]);
  const deviceId = resolveIdentity(cfg);
  if (!deviceId) throw new Error('Missing service identity');
  const controlDir = process.env.DEVSPACE_AGENT_CONTROL_DIR
    ? path.resolve(process.env.DEVSPACE_AGENT_CONTROL_DIR)
    : path.join(os.homedir(), '.devspace-ultra', 'agent-control');
  // Do not create a control directory, alter ACLs, or adopt an unverified service.
  assertPrivateDirectory(controlDir);
  const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
  const reportPath = path.join(controlDir, hash + '.monitor-health.json');
  let previous;
  try {
    fs.lstatSync(reportPath);
    assertPrivateFile(reportPath);
    previous = readBoundedJson(reportPath, 4096);
    if (previous.version !== 1 || previous.deviceId !== deviceId) throw new Error('Monitor identity mismatch');
    if ((previous.releaseDir && !samePath(previous.releaseDir, cfg.releaseDir)) ||
        (previous.configDir && !samePath(previous.configDir, cfg.configDir))) {
      previous = undefined;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  // ipc-control authenticates private IPC and checks live owner identity. Only fixed STATUS action.
  const probe = spawnSync(process.execPath, [path.join(__dirname, 'ipc-control.js'), 'status', '--device-id', deviceId, '--json'], {
    encoding: 'utf8', timeout: 35_000, maxBuffer: 65_536, windowsHide: true
  });
  let status;
  if (!probe.error && (probe.status === 0 || probe.status === 1)) {
    try { status = JSON.parse(probe.stdout); } catch {}
    if ((probe.status === 0) !== (status?.ok === true)) status = undefined;
  }
  let ownerExists = true;
  try { fs.lstatSync(path.join(controlDir, hash + '.daemon.lock')); }
  catch (err) { if (err.code === 'ENOENT') ownerExists = false; }
  let currentBootEpochFingerprint;
  let requireCurrentBootMatch = false;
  if (process.platform === 'win32') {
    requireCurrentBootMatch = true;
    try {
      const curBoot = probeWindowsBootIdentity();
      if (curBoot && typeof curBoot.bootEpochFingerprint === 'string' && HEX64_REGEX.test(curBoot.bootEpochFingerprint)) {
        currentBootEpochFingerprint = curBoot.bootEpochFingerprint;
      }
    } catch {}
  }
  const now = Date.now();
  const recCtx = status && status.recoveryContext && typeof status.recoveryContext === 'object' ? status.recoveryContext : undefined;
  const expectedAttemptInstanceId = recCtx && typeof recCtx.expectedAttemptInstanceId === 'string'
    ? recCtx.expectedAttemptInstanceId
    : undefined;
  const expectedPreviousInstanceId = (recCtx && typeof recCtx.expectedPreviousInstanceId === 'string'
    ? recCtx.expectedPreviousInstanceId
    : undefined) || (status && status.ownerContext && typeof status.ownerContext.instanceId === 'string'
    ? status.ownerContext.instanceId
    : undefined);
  const expectedRecoveryBootFingerprint = recCtx && typeof recCtx.bootEpochFingerprint === 'string'
    ? recCtx.bootEpochFingerprint
    : undefined;
  const recoveryStartedAt = recCtx && Number.isFinite(recCtx.startedAt)
    ? recCtx.startedAt
    : undefined;
  const health = classifyHealth(status, {
    ...cfg,
    deviceId,
    ...(currentBootEpochFingerprint ? { currentBootEpochFingerprint } : {}),
    requireCurrentBootMatch,
    requireAttemptCorrelation: true,
    requireRecoveryContextMeta: true,
    ...(expectedAttemptInstanceId ? { expectedAttemptInstanceId } : {}),
    ...(expectedPreviousInstanceId ? { expectedPreviousInstanceId } : {}),
    ...(expectedRecoveryBootFingerprint ? { expectedRecoveryBootFingerprint } : {}),
    ...(recoveryStartedAt !== undefined ? { recoveryStartedAt } : {})
  }, ownerExists, previous, now);
  const report = {
    version: 1,
    deviceId,
    releaseDir: cfg.releaseDir,
    configDir: cfg.configDir,
    ...(currentBootEpochFingerprint ? { bootEpochFingerprint: currentBootEpochFingerprint } : {}),
    ...(status && status.ok === true ? {
      daemonPid: status.daemonPid,
      ...(typeof status.instanceId === 'string' ? { instanceId: status.instanceId } : {}),
      ...(Number.isSafeInteger(status.agentPid) ? { agentPid: status.agentPid } : {})
    } : {}),
    ...health,
    recordedAt: new Date(now).toISOString()
  };
  atomicJson(reportPath, report);
  // Scheduler exit status is the local alert surface; no external delivery is implied.
  console.log(JSON.stringify(report));
  return health.phase === 'ALERT' ? 1 : 0;
}

if (require.main === module) {
  try { process.exitCode = run(); }
  catch { console.error('[HEALTH_MONITOR] Unverified monitor configuration or state; operator inspection required.'); process.exitCode = 2; }
}
module.exports = { classifyHealth, ALERT_AFTER_MS };
