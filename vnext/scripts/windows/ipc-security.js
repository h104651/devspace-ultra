const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { performance } = require('perf_hooks');

function validateWindowsAcl(target, kind, create = false, options = {}) {
  const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR;
  if (!root) throw new Error('IPC_ACL_UNAVAILABLE: SystemRoot missing');
  const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'ipc-private-acl.ps1'), '-LiteralPath', target, '-Kind', kind];
  if (create) args.push('-Create');
  if (options.allowTrustedInherited) args.push('-AllowTrustedInherited');
  if (options.checkParentOnly) args.push('-CheckParentOnly');
  // Windows PowerShell 5.1 must never inherit PowerShell 7 module search paths.
  // Normalize the key case too: Windows environment variable names are case-insensitive.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'));
  env.PSModulePath = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  const result = spawnSync(powershell, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 60000 });
  if (result.error || result.status !== 0) throw new Error('IPC_ACL_INVALID: protected local control path not verified');
}

function assertPrivateDirectory(target, create = false, options = {}) {
  target = path.resolve(target);
  if (create && !fs.existsSync(path.dirname(target))) fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    validateWindowsAcl(target, 'Directory', create, options);
  } else {
    if (create) {
      try { fs.mkdirSync(target, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
      throw new Error('IPC_ACL_INVALID: private control directory not verified');
    }
  }
  return target;
}

function assertSafeMissingDirectoryParent(target) {
  target = path.resolve(target);
  if (process.platform === 'win32') {
    validateWindowsAcl(target, 'Directory', false, { checkParentOnly: true });
    return target;
  }
  let cur = path.dirname(target);
  while (cur && cur !== path.dirname(cur)) {
    try {
      const stat = fs.lstatSync(cur);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('IPC_ACL_INVALID: invalid ancestor');
      if (stat.uid !== process.getuid() && stat.uid !== 0) throw new Error('IPC_ACL_INVALID: untrusted ancestor owner');
      return target;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        cur = path.dirname(cur);
        continue;
      }
      throw err;
    }
  }
  throw new Error('IPC_ACL_INVALID: parent directory not found');
}

function assertPrivateFile(target) {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('IPC_FILE_INVALID: not a regular file');
  if (process.platform === 'win32') validateWindowsAcl(target, 'File');
  else if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error('IPC_ACL_INVALID: private control file not verified');
}

const WIN_ATOMIC_RENAME_RETRY_DELAYS_MS = Object.freeze([10, 20, 30, 50, 75, 100]);
const WIN_ATOMIC_RENAME_MAX_ELAPSED_MS = 350;
const WIN_TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSyncMs(ms) {
  if (!(ms > 0)) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

// Checks via lstatSync that an existing target is a regular file and not a symlink or
// directory junction. This does not claim to detect every Windows reparse point tag.
function assertSafeAtomicTarget(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('IPC_FILE_INVALID: target is not a regular file');
  }
}

function isTransientWindowsRenameError(err) {
  return process.platform === 'win32' &&
    Boolean(err) &&
    err.syscall === 'rename' &&
    WIN_TRANSIENT_RENAME_ERROR_CODES.has(err.code);
}

// Opt-in bounded Windows sharing-contention retry for control/owner publish.
// Uses monotonic performance.now() for the retry scheduling budget; synchronous OS
// syscalls (fs.renameSync, fs.lstatSync, callback I/O) are not preempted by this budget.
function renameWithBoundedWindowsRetry(temp, target, options = {}) {
  const renameFn = typeof options.renameSync === 'function' ? options.renameSync : fs.renameSync;
  const beforeRenameAttempt = options.beforeRenameAttempt;
  if (typeof beforeRenameAttempt !== 'function') {
    throw new Error('IPC_RETRY_GUARD_REQUIRED: beforeRenameAttempt callback is required');
  }
  const maxDelays = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs.slice(0, WIN_ATOMIC_RENAME_RETRY_DELAYS_MS.length).map(d => Math.min(100, Math.max(0, Number(d) || 0)))
    : WIN_ATOMIC_RENAME_RETRY_DELAYS_MS;
  const maxElapsedMs = Number.isFinite(options.maxElapsedMs)
    ? Math.min(WIN_ATOMIC_RENAME_MAX_ELAPSED_MS, Math.max(0, options.maxElapsedMs))
    : WIN_ATOMIC_RENAME_MAX_ELAPSED_MS;
  const startedAt = performance.now();

  // Verify ownership/lifecycle guard and target safety before the initial rename.
  beforeRenameAttempt();
  assertSafeAtomicTarget(target);

  let attempt = 0;
  while (true) {
    try {
      renameFn(temp, target);
      return;
    } catch (err) {
      if (!isTransientWindowsRenameError(err) || attempt >= maxDelays.length) {
        throw err;
      }
      const delayMs = maxDelays[attempt];
      const elapsedBeforeSleep = performance.now() - startedAt;
      if (elapsedBeforeSleep + delayMs > maxElapsedMs) {
        throw err;
      }
      // Abort immediately without sleeping if ownership, lifecycle guard, or target safety already failed.
      beforeRenameAttempt();
      assertSafeAtomicTarget(target);

      attempt += 1;
      sleepSyncMs(delayMs);

      // Re-verify ownership, lifecycle guard, target safety, and monotonic retry budget
      // after waiting and validation, immediately before the next rename attempt.
      beforeRenameAttempt();
      assertSafeAtomicTarget(target);
      const elapsedAfterWaitAndValidation = performance.now() - startedAt;
      if (elapsedAfterWaitAndValidation > maxElapsedMs) {
        throw err;
      }
    }
  }
}

function atomicJson(target, value, options = {}) {
  if (options && options.windowsRenameRetry === true && typeof options.beforeRenameAttempt !== 'function') {
    throw new Error('IPC_RETRY_GUARD_REQUIRED: beforeRenameAttempt callback is required');
  }
  const temp = target + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (options && options.windowsRenameRetry === true) {
      renameWithBoundedWindowsRetry(temp, target, options);
    } else {
      const renameFn = options && typeof options.renameSync === 'function' ? options.renameSync : fs.renameSync;
      renameFn(temp, target);
    }
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

function readBoundedJson(target, maxBytes) {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) throw new Error('IPC_FILE_INVALID');
  const data = fs.readFileSync(target, 'utf8');
  if (Buffer.byteLength(data, 'utf8') > maxBytes) throw new Error('IPC_PAYLOAD_TOO_LARGE');
  return JSON.parse(data);
}

function mailboxPath(controlDir, hash, instanceId) {
  if (!/^[a-f0-9]{64}$/.test(hash) || !/^[a-f0-9]{32}$/.test(instanceId)) throw new Error('IPC_IDENTITY_INVALID');
  return path.join(controlDir, hash + '.' + instanceId + '.ipc');
}

async function sendMailboxRequest(endpoint, payload, timeoutMs) {
  const requestId = crypto.randomBytes(16).toString('hex');
  const requestPath = path.join(endpoint, 'req-' + requestId + '.json');
  const responsePath = path.join(endpoint, 'resp-' + requestId + '.json');
  const request = { ...payload };
  if (Buffer.byteLength(JSON.stringify(request), 'utf8') > 4096) throw new Error('IPC_PAYLOAD_TOO_LARGE');
  atomicJson(requestPath, request);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (fs.existsSync(responsePath)) return readBoundedJson(responsePath, 65536);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('IPC_TIMEOUT: mailbox response not confirmed');
  } finally {
    // Only clean the two unique paths generated by this client, never other requests.
    try { fs.unlinkSync(requestPath); } catch {}
    try { fs.unlinkSync(responsePath); } catch {}
  }
}

module.exports = { assertPrivateDirectory, assertSafeMissingDirectoryParent, assertPrivateFile, atomicJson, readBoundedJson, mailboxPath, sendMailboxRequest };
