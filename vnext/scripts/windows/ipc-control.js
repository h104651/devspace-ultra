const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { resolveConfiguration, resolveIdentity } = require('./service-config');
const { assertPrivateDirectory, assertPrivateFile, readBoundedJson, mailboxPath, sendMailboxRequest } = require('./ipc-security');

function parseArgs(argv) {
  const command = argv[0];
  const opts = { command, json: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === '--device-id' && next) { opts.deviceId = next; i++; }
    else if (a === '--config-dir' && next) { opts.configDir = next; i++; }
    else if (a === '--timeout-ms' && next) { opts.timeoutMs = Number(next); i++; }
    else if (a === '--json') { opts.json = true; }
  }
  return opts;
}

function readDeviceIdFromEnv(envPath) {
  if (!fs.existsSync(envPath)) return undefined;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*AGENT_ID\s*=\s*(.+)\s*$/);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return undefined;
}

function readVerifiedLastKnownHealth(controlDir, hash, deviceId) {
  try {
    const healthPath = path.join(controlDir, `${hash}.health.json`);
    assertPrivateDirectory(controlDir);
    assertPrivateFile(healthPath);
    const health = readBoundedJson(healthPath, 4096);
    if (health && typeof health === 'object' && !Array.isArray(health) &&
        health.version === 1 && typeof health.deviceId === 'string' && health.deviceId.toLowerCase() === deviceId.toLowerCase() &&
        ['STARTING', 'WORKER_RUNNING', 'RESTART_BACKOFF', 'FAIL_CLOSED', 'CIRCUIT_BREAKER', 'STOPPED', 'STOPPED_UNCLEAN'].includes(health.phase) &&
        typeof health.reason === 'string' && /^[A-Z0-9_.:-]{1,120}$/.test(health.reason) &&
        typeof health.recordedAt === 'string' && Number.isFinite(Date.parse(health.recordedAt)) &&
        (health.instanceId === undefined || /^[a-f0-9]{32}$/.test(health.instanceId))) {
      return {
        deviceId: health.deviceId,
        phase: health.phase,
        reason: health.reason,
        recordedAt: new Date(health.recordedAt).toISOString(),
        exitCode: Number.isInteger(health.exitCode) ? health.exitCode : null,
        ...(typeof health.instanceId === 'string' ? { instanceId: health.instanceId } : {})
      };
    }
  } catch { /* Missing or unverifiable diagnostics must never hide offline status. */ }
  return undefined;
}

function readVerifiedRecoveryDiagnostic(controlDir, hash, deviceId) {
  try {
    const diagPath = path.join(controlDir, `${hash}.recovery-diagnostic.json`);
    assertPrivateDirectory(controlDir);
    assertPrivateFile(diagPath);
    const diag = readBoundedJson(diagPath, 8192);
    if (diag && typeof diag === 'object' && !Array.isArray(diag) &&
        diag.version === 1 && typeof diag.deviceId === 'string' && diag.deviceId.toLowerCase() === deviceId.toLowerCase() &&
        ['RECOVERY_PENDING_GATEWAY', 'FAIL_CLOSED', 'COMMITTED'].includes(diag.state) &&
        typeof diag.reason === 'string' && /^[A-Z0-9_.:-]{1,120}$/.test(diag.reason) &&
        typeof diag.recordedAt === 'string' && Number.isFinite(Date.parse(diag.recordedAt)) &&
        (diag.bootEpochFingerprint === undefined || /^[a-f0-9]{64}$/.test(diag.bootEpochFingerprint)) &&
        (diag.attemptInstanceId === undefined || /^[a-f0-9]{32}$/.test(diag.attemptInstanceId)) &&
        (diag.newInstanceId === undefined || /^[a-f0-9]{32}$/.test(diag.newInstanceId)) &&
        (diag.previousInstanceId === undefined || /^[a-f0-9]{32}$/.test(diag.previousInstanceId)) &&
        (diag.backupDirName === undefined || (typeof diag.backupDirName === 'string' && diag.backupDirName.length <= 128 && !/[\\/]/.test(diag.backupDirName)))) {
      return {
        deviceId: diag.deviceId,
        state: diag.state,
        reason: diag.reason,
        recordedAt: new Date(diag.recordedAt).toISOString(),
        ...(typeof diag.bootEpochFingerprint === 'string' ? { bootEpochFingerprint: diag.bootEpochFingerprint } : {}),
        ...(typeof diag.attemptInstanceId === 'string' ? { attemptInstanceId: diag.attemptInstanceId } : {}),
        ...(typeof diag.newInstanceId === 'string' ? { newInstanceId: diag.newInstanceId } : {}),
        ...(typeof diag.previousInstanceId === 'string' ? { previousInstanceId: diag.previousInstanceId } : {}),
        ...(typeof diag.backupDirName === 'string' ? { backupDirName: diag.backupDirName } : {})
      };
    }
  } catch { /* Missing or unverifiable recovery diagnostics must never hide offline status. */ }
  return undefined;
}

function attachVerifiedOfflineDiagnostics(result, controlDir, hash, deviceId, ownerContext = null) {
  const lastKnownHealth = readVerifiedLastKnownHealth(controlDir, hash, deviceId);
  if (lastKnownHealth) {
    result.lastKnownHealth = lastKnownHealth;
  }
  const diag = readVerifiedRecoveryDiagnostic(controlDir, hash, deviceId);
  if (diag) {
    const diagMs = Date.parse(diag.recordedAt);
    const diagAttempt = diag.attemptInstanceId || diag.newInstanceId;
    const staleAgainstOwner = ownerContext && Number.isFinite(ownerContext.startedAt) &&
      diagMs < ownerContext.startedAt && diagAttempt !== ownerContext.instanceId;
    const staleAgainstHealth = lastKnownHealth &&
      Date.parse(lastKnownHealth.recordedAt) > diagMs &&
      (!lastKnownHealth.instanceId || !diagAttempt || lastKnownHealth.instanceId !== diagAttempt);
    if (!staleAgainstOwner && !staleAgainstHealth) {
      result.recoveryDiagnostic = diag;
    }
  }
  if (ownerContext) {
    result.ownerContext = ownerContext;
  }
  return result;
}

function resolveControlFile(opts) {
  const controlDir = process.env.DEVSPACE_AGENT_CONTROL_DIR
    ? path.resolve(process.env.DEVSPACE_AGENT_CONTROL_DIR)
    : path.join(os.homedir(), '.devspace-ultra', 'agent-control');

  let deviceId = opts.deviceId;
  if (!deviceId && opts.configDir) {
    deviceId = readDeviceIdFromEnv(path.join(path.resolve(opts.configDir), '.env'));
  }
  if (!deviceId) {
    deviceId = resolveIdentity(resolveConfiguration([]));
  }

  if (deviceId) {
    const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
    const controlPath = path.join(controlDir, `${hash}.control.json`);
    if (!fs.existsSync(controlPath)) {
      const result = { error: `CONTROL_NOT_FOUND: No active control record for device '${deviceId}' at '${controlPath}'.` };
      // Historical diagnostic only; never make an offline control request successful.
      if (opts.command === 'status') {
        attachVerifiedOfflineDiagnostics(result, controlDir, hash, deviceId);
      }
      return result;
    }
    assertPrivateDirectory(controlDir);
    assertPrivateFile(controlPath);
    const control = readBoundedJson(controlPath, 65536);
    if (!control.deviceId || control.deviceId.toLowerCase() !== deviceId.toLowerCase()) return { error: 'DEVICE_MISMATCH: control record belongs to another device.' };
    const ownerPath = path.join(controlDir, `${hash}.daemon.lock`);
    assertPrivateFile(ownerPath);
    const owner = readBoundedJson(ownerPath, 4096);
    if (owner.daemonPid !== control.daemonPid || owner.deviceId !== control.deviceId || owner.instanceId !== control.instanceId ||
        !Number.isInteger(control.daemonPid) || control.daemonPid <= 0 || !/^[a-f0-9]{64}$/.test(control.ipcSecret || '')) {
      return { error: 'IPC_IDENTITY_INVALID: control ownership not verified.' };
    }
    try { process.kill(control.daemonPid, 0); } catch {
      const result = { error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.' };
      if (opts.command === 'status') {
        const ownerContext = {
          instanceId: control.instanceId,
          ...(typeof control.bootEpochFingerprint === 'string' ? { bootEpochFingerprint: control.bootEpochFingerprint } : {}),
          ...(Number.isFinite(control.startedAt) ? { startedAt: control.startedAt } : {})
        };
        attachVerifiedOfflineDiagnostics(result, controlDir, hash, deviceId, ownerContext);
      }
      return result;
    }
    if (process.platform === 'win32') {
      if (control.ipcTransport !== 'mailbox' || path.resolve(control.ipcEndpoint) !== mailboxPath(controlDir, hash, control.instanceId)) return { error: 'IPC_ENDPOINT_INVALID' };
      assertPrivateDirectory(control.ipcEndpoint);
    } else {
      const userName = (process.env.USERNAME || process.env.USER || os.userInfo().username || 'user').toLowerCase();
      const userHash = crypto.createHash('sha256').update(userName).digest('hex').slice(0, 12);
      const expected = path.join(controlDir, `${userHash}-${hash.slice(0, 16)}.sock`);
      const stat = fs.lstatSync(expected);
      if (control.ipcTransport !== 'socket' || control.ipcEndpoint !== expected || !stat.isSocket() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) return { error: 'IPC_ENDPOINT_INVALID' };
    }
    return { controlPath, control };
  }

  return { error: 'IDENTITY_REQUIRED: specify --device-id or configure an explicit service identity.' };
}

function sendIpcRequest(endpoint, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let buffer = '';
    const timer = setTimeout(() => {
      try { socket.destroy(); } catch {}
      reject(new Error(`IPC_TIMEOUT: Timed out waiting for daemon IPC response after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(JSON.stringify(payload) + '\n');
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buffer.slice(0, nl).trim()));
        } catch (err) {
          reject(err);
        } finally {
          socket.end();
        }
      }
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.command || !['status', 'shutdown'].includes(opts.command)) {
    console.error('Usage: node ipc-control.js <status|shutdown> [--device-id <id>] [--config-dir <dir>] [--timeout-ms <ms>] [--json]');
    process.exit(2);
  }

  let resolved;
  try { resolved = resolveControlFile(opts); } catch {
    resolved = { error: 'IPC_CONTROL_UNVERIFIED: private path, identity, or ownership validation failed.' };
  }
  if (resolved.error) {
    if (opts.json) console.log(JSON.stringify({
      ok: false,
      error: resolved.error,
      ...(resolved.lastKnownHealth ? { lastKnownHealth: resolved.lastKnownHealth } : {}),
      ...(resolved.recoveryDiagnostic ? { recoveryDiagnostic: resolved.recoveryDiagnostic } : {}),
      ...(resolved.ownerContext ? { ownerContext: resolved.ownerContext } : {})
    }));
    else {
      console.error(resolved.error);
      if (resolved.lastKnownHealth) console.error('Last known local health:', JSON.stringify(resolved.lastKnownHealth));
      if (resolved.recoveryDiagnostic) console.error('Recovery diagnostic:', JSON.stringify(resolved.recoveryDiagnostic));
    }
    process.exit(1);
  }

  const ctrl = resolved.control;
  const action = opts.command === 'shutdown' ? 'SHUTDOWN' : 'STATUS';
  const reqTimeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 10000;
  const ipcWaitMs = action === 'SHUTDOWN' ? reqTimeoutMs + 6000 : 5000;

  try {
    const send = ctrl.ipcTransport === 'mailbox' ? sendMailboxRequest : sendIpcRequest;
    const resp = await send(
      ctrl.ipcEndpoint,
      {
        action,
        token: ctrl.ipcSecret,
        deviceId: ctrl.deviceId,
        ...(action === 'SHUTDOWN' ? { timeoutMs: reqTimeoutMs } : {})
      },
      ipcWaitMs
    );
    if (resp && resp.ok && (resp.deviceId !== ctrl.deviceId || resp.daemonPid !== ctrl.daemonPid || resp.instanceId !== ctrl.instanceId)) throw new Error('IPC_RESPONSE_IDENTITY_MISMATCH');
    if (ctrl.ipcTransport === 'mailbox' && action === 'SHUTDOWN' && resp && resp.ok) {
      try { fs.rmdirSync(ctrl.ipcEndpoint); } catch {}
    }
    if (opts.json) {
      console.log(JSON.stringify(resp));
    } else {
      console.log(JSON.stringify(resp, null, 2));
    }
    process.exit(resp && resp.ok ? 0 : 1);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (opts.json) console.log(JSON.stringify({ ok: false, error: msg, daemonPid: ctrl.daemonPid, agentPid: ctrl.agentPid, lockPath: ctrl.lockPath }));
    else console.error(msg);
    process.exit(1);
  }
}

main();
