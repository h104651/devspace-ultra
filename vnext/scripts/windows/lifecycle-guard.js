const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { resolveShutdownWatcherExe } = require('./shutdown-watcher');

let cachedRealSelfFileTime = null;

function probeRealSelfFileTime(exePathIfPresent) {
  if (cachedRealSelfFileTime) return cachedRealSelfFileTime;
  const env = buildSanitizedHelperEnv(process.env);
  let out;
  if (exePathIfPresent) {
    out = execFileSync(exePathIfPresent, ['--probe-creation-filetime', String(process.pid)], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 15_000
    }).trim();
  } else {
    const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR;
    if (!root) throw new Error('SYSTEMROOT_MISSING');
    const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    out = execFileSync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', `[System.Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToFileTimeUtc().ToString()`],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30_000 }
    ).trim();
  }
  if (!/^[1-9]\d{16,18}$/.test(out)) {
    throw new Error('INVALID_SELF_FILETIME');
  }
  cachedRealSelfFileTime = out;
  return out;
}

const SAFE_RUNTIME_ENV_KEYS = new Set([
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'TEMP', 'TMP', 'PATH',
  'COMSPEC', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'HOME', 'LANG', 'LC_ALL'
]);

function buildSanitizedHelperEnv(baseEnv = process.env) {
  const env = Object.fromEntries(
    Object.entries(baseEnv).filter(([key]) => SAFE_RUNTIME_ENV_KEYS.has(key.toUpperCase()))
  );
  if (process.platform === 'win32') {
    const root = baseEnv.SystemRoot || baseEnv.SYSTEMROOT || baseEnv.WINDIR;
    if (root) {
      env.PSModulePath = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
    }
  }
  return env;
}

function computeGuardScope(controlDir, deviceHash) {
  const resolvedDir = path.resolve(controlDir);
  const normalizedDir = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
  const scopeHash = crypto.createHash('sha256').update(`${normalizedDir}|${deviceHash}`).digest('hex').slice(0, 32);
  return {
    scopeHash,
    mutexName: process.platform === 'win32' ? `Local\\DevSpaceUltra-Lifecycle-${scopeHash}` : null,
    guardFilePath: path.join(resolvedDir, `${deviceHash}.lifecycle.guard`)
  };
}

function buildWindowsDotNetFallbackScript() {
  // Uses the exact same Local\ Named Mutex and FileShare.None contract as shutdown-watcher.cs
  // without loading PowerShell utility modules (ConvertFrom-Json/ConvertTo-Json) so cold start is fast.
  return [
    '$ErrorActionPreference = "Stop"',
    '$line = [Console]::In.ReadLine()',
    'if (-not $line) { exit 2 }',
    'function Get-JsonStr([string]$j, [string]$k) {',
    '  $q = [char]34',
    '  $pat = $q + [regex]::Escape($k) + $q + "\\s*:\\s*" + $q + "((?:\\\\.|[^" + $q + "\\\\])*)" + $q',
    '  $m = [regex]::Match($j, $pat)',
    '  if (-not $m.Success) { return $null }',
    '  return [regex]::Unescape($m.Groups[1].Value)',
    '}',
    'function Get-JsonInt([string]$j, [string]$k) {',
    '  $q = [char]34',
    '  $pat = $q + [regex]::Escape($k) + $q + "\\s*:\\s*(\\d+)"',
    '  $m = [regex]::Match($j, $pat)',
    '  if (-not $m.Success) { return -1 }',
    '  return [int]$m.Groups[1].Value',
    '}',
    '$parentPid = Get-JsonInt $line "parentPid"',
    '$expectedFt = Get-JsonStr $line "parentCreationFileTime"',
    '$mutexName = Get-JsonStr $line "mutexName"',
    '$guardFile = Get-JsonStr $line "guardFilePath"',
    '$nonce = Get-JsonStr $line "nonce"',
    'if ($parentPid -le 0 -or -not $expectedFt -or ($mutexName -notmatch "^Local\\\\DevSpaceUltra-Lifecycle-[a-f0-9]{32}$") -or ($nonce -notmatch "^[a-f0-9]{32,64}$")) { exit 3 }',
    'try {',
    '  $parentProc = [System.Diagnostics.Process]::GetProcessById($parentPid)',
    '  $actualFt = $parentProc.StartTime.ToFileTimeUtc().ToString()',
    '  if ($actualFt -cne $expectedFt) { exit 4 }',
    '} catch { exit 4 }',
    '$createdNew = $false',
    '$mutex = New-Object System.Threading.Mutex($false, $mutexName, [ref]$createdNew)',
    '$owned = $false',
    '$abandoned = $false',
    '$fs = $null',
    'try {',
    '  try { $owned = $mutex.WaitOne(0, $false) } catch [System.Threading.AbandonedMutexException] { $owned = $true; $abandoned = $true }',
    '  if (-not $owned) {',
    '    [Console]::Out.WriteLine("{""type"":""GUARD_BUSY"",""nonce"":""" + $nonce + """}")',
    '    [Console]::Out.Flush()',
    '    exit 10',
    '  }',
    '  try {',
    '    $fs = New-Object System.IO.FileStream($guardFile, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
    '  } catch {',
    '    [Console]::Out.WriteLine("{""type"":""GUARD_BUSY"",""nonce"":""" + $nonce + """}")',
    '    [Console]::Out.Flush()',
    '    exit 10',
    '  }',
    '  $abStr = if ($abandoned) { "true" } else { "false" }',
    '  [Console]::Out.WriteLine("{""type"":""GUARD_ACQUIRED"",""pid"":" + $PID + ",""abandoned"":" + $abStr + ",""nonce"":""" + $nonce + """}")',
    '  [Console]::Out.Flush()',
    '  while ($true) {',
    '    $cmd = [Console]::In.ReadLine()',
    '    if ($null -eq $cmd) { break }',
    '    $t = Get-JsonStr $cmd "type"',
    '    $n = Get-JsonStr $cmd "nonce"',
    '    if ($t -ceq "RELEASE" -and $n -ceq $nonce) { break }',
    '  }',
    '  exit 0',
    '} finally {',
    '  if ($fs) { try { $fs.Dispose() } catch {} }',
    '  if ($owned) { try { $mutex.ReleaseMutex() } catch {} }',
    '  try { $mutex.Dispose() } catch {}',
    '  try { $parentProc.Dispose() } catch {}',
    '}'
  ].join('\n');
}

function buildPosixFlockHolderCode() {
  return [
    'const readline = require("readline");',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'let expectedNonce = null;',
    'rl.on("line", (line) => {',
    '  try {',
    '    const msg = JSON.parse(line);',
    '    if (!expectedNonce && msg && typeof msg.nonce === "string") {',
    '      expectedNonce = msg.nonce;',
    '      process.stdout.write(JSON.stringify({ type: "GUARD_ACQUIRED", pid: process.pid, abandoned: false, nonce: expectedNonce }) + "\\n");',
    '      return;',
    '    }',
    '    if (msg && msg.type === "RELEASE" && msg.nonce === expectedNonce) {',
    '      process.exit(0);',
    '    }',
    '  } catch {}',
    '});',
    'rl.on("close", () => process.exit(0));'
  ].join(' ');
}

function buildPosixPythonFlockCode() {
  return [
    'import fcntl, json, os, sys',
    'cfg = json.loads(sys.stdin.readline())',
    'fd = os.open(cfg["guardFilePath"], os.O_CREAT | os.O_RDWR, 0o600)',
    'try:',
    '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
    'except BlockingIOError:',
    '    sys.stdout.write(json.dumps({"type":"GUARD_BUSY","nonce":cfg["nonce"]}) + "\\n")',
    '    sys.stdout.flush()',
    '    sys.exit(10)',
    'sys.stdout.write(json.dumps({"type":"GUARD_ACQUIRED","pid":os.getpid(),"abandoned":False,"nonce":cfg["nonce"]}) + "\\n")',
    'sys.stdout.flush()',
    'for line in sys.stdin:',
    '    try:',
    '        m = json.loads(line)',
    '        if m.get("type") == "RELEASE" and m.get("nonce") == cfg["nonce"]:',
    '            break',
    '    except Exception:',
    '        pass',
    'os.close(fd)',
    'sys.exit(0)'
  ].join('\n');
}

function spawnGuardProcess(command, args, initPayload, nonce, backend, meta, timeoutMs) {
  return new Promise((resolve) => {
    const env = buildSanitizedHelperEnv(process.env);
    let child;
    try {
      child = spawn(command, args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      resolve({ ok: false, errorCode: err && err.code ? err.code : 'SPAWN_FAILED', reason: 'LIFECYCLE_GUARD_SPAWN_FAILED' });
      return;
    }

    // Prevent unhandled EPIPE error events when a busy lock guard (e.g. flock -n) exits before stdin write finishes.
    if (child.stdin) child.stdin.on('error', () => {});
    if (child.stdout) child.stdout.on('error', () => {});
    if (child.stderr) child.stderr.on('error', () => {});

    let settled = false;
    let acquired = false;
    let released = false;
    let lostNotified = false;
    const lostCallbacks = [];
    let stdoutBuf = '';
    let stderrBuf = '';

    const notifyLost = () => {
      if (released || lostNotified || !acquired) return;
      lostNotified = true;
      acquired = false;
      for (const cb of lostCallbacks) {
        try { cb(); } catch {}
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, reason: 'LIFECYCLE_GUARD_TIMEOUT' });
    }, timeoutMs);

    const finalizeError = (reason, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      resolve({ ok: false, reason, stderr: stderrBuf.slice(0, 500), ...extra });
    };

    function createHandle(pid, abandoned) {
      let exitPromise = null;
      const getExitPromise = () => {
        if (!exitPromise) {
          exitPromise = new Promise((done) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              done();
              return;
            }
            const t = setTimeout(() => {
              try { child.kill('SIGKILL'); } catch {}
              done();
            }, 2500);
            child.once('exit', () => {
              clearTimeout(t);
              done();
            });
          });
        }
        return exitPromise;
      };

      function release() {
        if (released) return;
        released = true;
        acquired = false;
        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.write(JSON.stringify({ type: 'RELEASE', nonce }) + '\n');
            child.stdin.end();
          }
        } catch {}
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill(); } catch {}
          }
        }, 300).unref();
      }

      async function releaseAsync() {
        const waitExit = getExitPromise();
        release();
        await waitExit;
      }

      return {
        ok: true,
        backend,
        mutexName: meta.mutexName,
        guardFilePath: meta.guardFilePath,
        pid,
        abandoned: !!abandoned,
        isHeld: () => acquired && !released && child.exitCode === null && child.signalCode === null,
        onLost: (cb) => {
          if (typeof cb === 'function') lostCallbacks.push(cb);
        },
        release,
        releaseAsync
      };
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const raw = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!raw) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (!msg || typeof msg !== 'object' || msg.nonce !== nonce) continue;
        if (msg.type === 'GUARD_BUSY') {
          finalizeError('LIFECYCLE_LOCK_CONFLICT_CONCURRENT_STARTUP', { busy: true });
          return;
        }
        if (msg.type === 'GUARD_ACQUIRED') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          acquired = true;
          resolve(createHandle(msg.pid || child.pid, msg.abandoned));
          return;
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 2048) stderrBuf += chunk;
    });

    child.on('error', (err) => {
      if (!settled) {
        finalizeError('LIFECYCLE_GUARD_SPAWN_FAILED', { errorCode: err && err.code ? err.code : 'SPAWN_ERROR' });
      } else {
        notifyLost();
      }
    });

    child.on('exit', (code) => {
      if (!settled) {
        if (code === 10) {
          finalizeError('LIFECYCLE_LOCK_CONFLICT_CONCURRENT_STARTUP', { busy: true });
        } else {
          finalizeError(`LIFECYCLE_GUARD_EXITED_${code}`);
        }
      } else {
        notifyLost();
      }
    });

    try {
      child.stdin.write(JSON.stringify(initPayload) + '\n');
    } catch {
      finalizeError('LIFECYCLE_GUARD_STDIN_FAILED');
    }
  });
}

async function acquireOsLifecycleGuard({
  controlDir,
  deviceHash,
  releaseDir,
  daemonPid = process.pid,
  daemonCreationFileTime,
  watcherExePath,
  timeoutMs = 15_000
}, options = {}) {
  if (typeof options.acquireLifecycleGuard === 'function') {
    return options.acquireLifecycleGuard({
      controlDir,
      deviceHash,
      releaseDir,
      daemonPid,
      daemonCreationFileTime,
      watcherExePath
    });
  }

  const scope = computeGuardScope(controlDir, deviceHash);
  const nonce = crypto.randomBytes(16).toString('hex');
  const trustProvidedFileTime = !options.selfProcessProbe && daemonPid === process.pid && typeof daemonCreationFileTime === 'string';

  if (process.platform === 'win32') {
    const defaultReleaseDir = releaseDir || path.resolve(__dirname, '../..');
    const exePath = resolveShutdownWatcherExe(defaultReleaseDir, process.arch, watcherExePath);
    const hasNativeHelper = fs.existsSync(exePath);

    if (hasNativeHelper) {
      let stat;
      try { stat = fs.lstatSync(exePath); } catch {
        return { ok: false, reason: 'LIFECYCLE_GUARD_HELPER_INVALID' };
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return { ok: false, reason: 'LIFECYCLE_GUARD_HELPER_INVALID' };
      }
      let realFt = trustProvidedFileTime ? daemonCreationFileTime : null;
      if (!realFt) {
        try {
          realFt = probeRealSelfFileTime(exePath);
        } catch {
          return { ok: false, reason: 'LIFECYCLE_GUARD_HELPER_FAILED:SELF_PROBE_FAILED' };
        }
      }
      // A present native helper is authoritative; if corrupt/failing, NEVER silently fall back!
      const initPayload = {
        parentPid: process.pid,
        parentCreationFileTime: realFt,
        mutexName: scope.mutexName,
        guardFilePath: scope.guardFilePath,
        nonce
      };
      const res = await spawnGuardProcess(exePath, ['--lifecycle-guard'], initPayload, nonce, 'windows-native-mutex', scope, timeoutMs);
      if (!res.ok) {
        if (res.busy) return res;
        return { ok: false, reason: `LIFECYCLE_GUARD_HELPER_FAILED:${res.reason}` };
      }
      return res;
    }

    // Native helper absent: use built-in Windows PowerShell .NET Mutex + FileShare.None with the exact same lock identity.
    const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR;
    if (!root) {
      return { ok: false, reason: 'LIFECYCLE_GUARD_SYSTEMROOT_MISSING' };
    }
    let realFt = trustProvidedFileTime ? daemonCreationFileTime : null;
    if (!realFt) {
      try {
        realFt = probeRealSelfFileTime(null);
      } catch {
        return { ok: false, reason: 'LIFECYCLE_GUARD_SELF_PROBE_FAILED' };
      }
    }
    const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const initPayload = {
      parentPid: process.pid,
      parentCreationFileTime: realFt,
      mutexName: scope.mutexName,
      guardFilePath: scope.guardFilePath,
      nonce
    };
    const encodedScript = Buffer.from(buildWindowsDotNetFallbackScript(), 'utf16le').toString('base64');
    const res = await spawnGuardProcess(
      powershell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedScript],
      initPayload,
      nonce,
      'windows-dotnet-mutex',
      scope,
      Math.max(timeoutMs, 35_000)
    );
    return res;
  }

  // POSIX (Linux CI): kernel flock(2) via util-linux `flock`, fallback to python3 fcntl.flock.
  const flockRes = await spawnGuardProcess(
    'flock',
    ['-E', '10', '-n', scope.guardFilePath, process.execPath, '-e', buildPosixFlockHolderCode()],
    { nonce },
    nonce,
    'posix-flock',
    scope,
    timeoutMs
  );
  if (flockRes.ok || flockRes.busy) {
    return flockRes;
  }
  if (flockRes.errorCode === 'ENOENT') {
    const pyRes = await spawnGuardProcess(
      'python3',
      ['-u', '-c', buildPosixPythonFlockCode()],
      { guardFilePath: scope.guardFilePath, nonce },
      nonce,
      'posix-python-flock',
      scope,
      timeoutMs
    );
    return pyRes;
  }
  return flockRes;
}

module.exports = {
  computeGuardScope,
  acquireOsLifecycleGuard
};
