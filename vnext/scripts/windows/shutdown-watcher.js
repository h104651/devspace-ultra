const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { probeProcessIdentity, classifyProcessIdentity } = require('./windows-boot-identity');

function resolveShutdownWatcherExe(releaseDir, arch = process.arch, overridePath = undefined) {
  if (overridePath) return path.resolve(overridePath);
  const targetArch = arch === 'arm64' ? 'arm64' : 'x64';
  return path.join(releaseDir, 'dist', 'windows', `shutdown-watcher-${targetArch}.exe`);
}

function startWindowsShutdownWatcher({
  releaseDir,
  daemonPid,
  daemonCreationFileTime,
  drainTimeoutMs = 3500,
  logger,
  onOsShutdown,
  onWatcherReady,
  watcherExePath
}, probeOptions = {}) {
  if (process.platform !== 'win32' && !watcherExePath) {
    return null;
  }

  const exePath = resolveShutdownWatcherExe(releaseDir, process.arch, watcherExePath);
  if (!fs.existsSync(exePath)) {
    logger?.log('[DAEMON][SHUTDOWN_WATCHER] Native shutdown watcher binary not present; Layer-2 boot recovery remains authoritative.');
    return null;
  }

  const nonce = crypto.randomBytes(16).toString('hex');
  const boundedDrainMs = Math.min(4000, Math.max(500, Number(drainTimeoutMs) || 3500));
  let stopped = false;
  let readyVerified = false;
  let watcherChild = null;
  let stdoutBuffer = '';

  try {
    watcherChild = spawn(exePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
  } catch (err) {
    logger?.log(`[DAEMON][SHUTDOWN_WATCHER] Failed to spawn native watcher: ${err && err.message ? err.message : 'unknown'}`);
    return null;
  }

  try {
    watcherChild.stdin.write(JSON.stringify({
      parentPid: daemonPid,
      parentCreationFileTime: daemonCreationFileTime,
      nonce,
      drainTimeoutMs: boundedDrainMs
    }) + '\n');
  } catch {
    try { watcherChild.kill(); } catch {}
    return null;
  }

  const readyTimer = setTimeout(() => {
    if (!readyVerified && !stopped) {
      logger?.log('[DAEMON][SHUTDOWN_WATCHER] Watcher did not verify identity in time; terminating helper.');
      stop();
    }
  }, 15_000);

  function verifyWatcherIdentity(claimedPid) {
    if (!Number.isInteger(claimedPid) || claimedPid !== watcherChild.pid) {
      return { ok: false, reason: 'WATCHER_PID_MISMATCH' };
    }
    const probed = probeProcessIdentity(claimedPid, probeOptions);
    if (probed.status !== 'FOUND') {
      return { ok: false, reason: `WATCHER_PROBE_FAILED:${probed.reason || probed.status}` };
    }
    if (probed.parentPid !== null && probed.parentPid !== daemonPid) {
      return { ok: false, reason: 'WATCHER_PARENT_PID_MISMATCH' };
    }
    const classified = classifyProcessIdentity({
      pid: claimedPid,
      creationFileTime: probed.creationFileTime,
      executablePath: exePath
    }, probed);
    if (classified.status !== 'SAME_PROCESS_STILL_ALIVE') {
      return { ok: false, reason: `WATCHER_EXECUTABLE_MISMATCH:${classified.reason || classified.status}` };
    }
    return { ok: true, creationFileTime: probed.creationFileTime };
  }

  function handleLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object' || msg.nonce !== nonce) return;

    if (msg.type === 'WATCHER_READY') {
      const idCheck = verifyWatcherIdentity(msg.pid);
      if (!idCheck.ok) {
        logger?.log(`[DAEMON][SHUTDOWN_WATCHER] Identity verification failed (${idCheck.reason}); terminating helper.`);
        stop();
        return;
      }
      readyVerified = true;
      clearTimeout(readyTimer);
      logger?.log(`[DAEMON][SHUTDOWN_WATCHER] Native watcher ready (pid=${msg.pid}, hwnd=${msg.hwnd || 'n/a'}).`);
      if (typeof onWatcherReady === 'function') {
        onWatcherReady({ pid: msg.pid, hwnd: msg.hwnd, exePath, creationFileTime: idCheck.creationFileTime });
      }
      return;
    }

    if (!readyVerified) return;

    if (msg.type === 'OS_QUERY_ENDSESSION') {
      logger?.log('[DAEMON][OS_SHUTDOWN] WM_QUERYENDSESSION received (responded TRUE); awaiting WM_ENDSESSION confirmation.');
      return;
    }

    if (msg.type === 'OS_ENDSESSION_CANCELLED') {
      logger?.log('[DAEMON][OS_SHUTDOWN] WM_ENDSESSION(FALSE) received; OS shutdown cancelled, continuing normal operation.');
      return;
    }

    if (msg.type === 'OS_ENDSESSION_CONFIRMED') {
      const timeoutMs = Math.min(boundedDrainMs, Number(msg.timeoutMs) || boundedDrainMs);
      logger?.log(`[DAEMON][OS_SHUTDOWN] WM_ENDSESSION(TRUE) confirmed; draining local agent (timeout=${timeoutMs}ms).`);
      if (typeof onOsShutdown === 'function') {
        onOsShutdown(timeoutMs);
      }
    }
  }

  watcherChild.stdout.setEncoding('utf8');
  watcherChild.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    let idx;
    while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, idx);
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      handleLine(line);
    }
  });

  watcherChild.on('exit', (code) => {
    clearTimeout(readyTimer);
    if (!stopped) {
      logger?.log(`[DAEMON][SHUTDOWN_WATCHER] Native watcher exited (code=${code}).`);
    }
  });

  watcherChild.on('error', () => {
    clearTimeout(readyTimer);
  });

  function notifyDrainComplete() {
    if (stopped || !watcherChild) return;
    try {
      watcherChild.stdin.write(JSON.stringify({ type: 'DRAIN_COMPLETE', nonce }) + '\n');
      watcherChild.stdin.end();
    } catch {}
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(readyTimer);
    if (watcherChild) {
      try { watcherChild.stdin.end(); } catch {}
      try { watcherChild.kill(); } catch {}
      watcherChild = null;
    }
  }

  return {
    pid: watcherChild.pid,
    exePath,
    notifyDrainComplete,
    stop
  };
}

module.exports = {
  resolveShutdownWatcherExe,
  startWindowsShutdownWatcher
};
