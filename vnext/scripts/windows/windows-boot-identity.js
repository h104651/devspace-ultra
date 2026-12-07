const { execFileSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const KERNEL_GENERAL_PROVIDER = 'Microsoft-Windows-Kernel-General';
const KERNEL_BOOT_PROVIDER = 'Microsoft-Windows-Kernel-Boot';
const EVENTLOG_PROVIDER = 'EventLog';
const EVENTLOG_AUDIT_PROVIDER = 'Microsoft-Windows-Eventlog';
const MAX_UINT64 = 18446744073709551615n;
const MAX_CORRELATION_TIME_SKEW_MS = 10 * 60 * 1000;
const MAX_CORRELATION_RECORD_SPREAD = 50000n;
const FILETIME_REGEX = /^[1-9]\d{16,18}$/;
const RECORD_ID_REGEX = /^[1-9]\d{0,19}$/;
const SMALL_UINT_REGEX = /^\d{1,3}$/;
const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function normalizePowershellEnv(baseEnv = process.env) {
  const root = baseEnv.SystemRoot || baseEnv.SYSTEMROOT || baseEnv.WINDIR;
  if (!root) {
    throw new Error('BOOT_IDENTITY_UNAVAILABLE: SystemRoot missing');
  }
  const env = Object.fromEntries(
    Object.entries(baseEnv).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH')
  );
  env.PSModulePath = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  return { root, env };
}

function defaultRunExe(exe, args, timeoutMs = 10000, extraEnv = undefined) {
  return execFileSync(exe, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    ...(extraEnv ? { env: extraEnv } : {})
  });
}

function parseBoundedRecordId(raw) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return null;
    return { value: raw, bigInt: BigInt(raw), raw: String(raw) };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!RECORD_ID_REGEX.test(trimmed)) return null;
    try {
      const bi = BigInt(trimmed);
      if (bi <= 0n || bi > MAX_UINT64) return null;
      return {
        value: bi <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bi) : trimmed,
        bigInt: bi,
        raw: trimmed
      };
    } catch {
      return null;
    }
  }
  return null;
}

function parseStrictSmallUint(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 999 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!SMALL_UINT_REGEX.test(trimmed)) return null;
  return Number.parseInt(trimmed, 10);
}

function isValidFileTimeString(value) {
  return typeof value === 'string' && FILETIME_REGEX.test(value);
}

function isValidUtcIsoTimestamp(value) {
  if (typeof value !== 'string' || !ISO_UTC_REGEX.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function parseSingleEventXml(xml, expectedProvider, expectedEventId) {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new Error(`BOOT_IDENTITY_UNAVAILABLE: Missing ${expectedProvider} Event ${expectedEventId}`);
  }
  const eventMatches = xml.match(/<Event(?:\s+[^>]*)?>[\s\S]*?<\/Event>/g);
  if (!eventMatches || eventMatches.length !== 1) {
    throw new Error(`BOOT_IDENTITY_UNAVAILABLE: Expected single <Event> for ${expectedProvider} Event ${expectedEventId}`);
  }
  const eventXml = eventMatches[0];

  const providerMatch = eventXml.match(/<Provider\s+[^>]*Name=(['"])([^'"]+)\1/i);
  if (!providerMatch || providerMatch[2] !== expectedProvider) {
    throw new Error(`BOOT_IDENTITY_UNAVAILABLE: Provider mismatch (expected ${expectedProvider})`);
  }

  const eventIdMatch = eventXml.match(/<EventID(?:\s+[^>]*)?>(\d+)<\/EventID>/i);
  if (!eventIdMatch || Number(eventIdMatch[1]) !== expectedEventId) {
    throw new Error(`BOOT_IDENTITY_UNAVAILABLE: EventID mismatch (expected ${expectedEventId})`);
  }

  const channelMatch = eventXml.match(/<Channel>([^<]+)<\/Channel>/i);
  if (!channelMatch || channelMatch[1].trim() !== 'System') {
    throw new Error('BOOT_IDENTITY_UNAVAILABLE: Event channel must be System');
  }

  const recordMatch = eventXml.match(/<EventRecordID>(\d+)<\/EventRecordID>/i);
  const recordParsed = recordMatch ? parseBoundedRecordId(recordMatch[1]) : null;
  if (!recordParsed) {
    throw new Error(`BOOT_IDENTITY_UNAVAILABLE: Invalid EventRecordID on ${expectedProvider} Event ${expectedEventId}`);
  }

  const timeMatch = eventXml.match(/<TimeCreated\s+[^>]*SystemTime=(['"])([^'"]+)\1/i);
  if (!timeMatch || !isValidUtcIsoTimestamp(timeMatch[2])) {
    throw new Error(`BOOT_IDENTITY_UNAVAILABLE: Invalid TimeCreated on ${expectedProvider} Event ${expectedEventId}`);
  }

  const data = {};
  const dataRegex = /<Data\s+Name=(['"])([^'"]+)\1>([^<]*)<\/Data>/gi;
  let m;
  while ((m = dataRegex.exec(eventXml)) !== null) {
    data[m[2]] = m[3];
  }

  return {
    provider: providerMatch[2],
    eventId: expectedEventId,
    channel: 'System',
    recordId: recordParsed.value,
    recordIdBigInt: recordParsed.bigInt,
    recordIdRaw: recordParsed.raw,
    timeCreatedUtc: timeMatch[2],
    timeCreatedMs: Date.parse(timeMatch[2]),
    data
  };
}

function computeBootEpochFingerprint(identity) {
  if (!identity || typeof identity !== 'object') {
    throw new Error('BOOT_IDENTITY_INVALID: Missing boot identity');
  }
  const kernelRecord = parseBoundedRecordId(identity.kernelBootRecordId);
  const eventLogRecord = parseBoundedRecordId(identity.eventLogStartRecordId);
  const bootMode = parseStrictSmallUint(identity.kernelBootMode);
  if (!kernelRecord || !eventLogRecord || !isValidUtcIsoTimestamp(identity.kernelStartTimeUtc) || bootMode === null) {
    throw new Error('BOOT_IDENTITY_INVALID: Missing mandatory fingerprint fields');
  }
  const canonical = JSON.stringify({
    kernelBootRecordId: kernelRecord.value,
    kernelStartTimeUtc: identity.kernelStartTimeUtc,
    kernelBootMode: bootMode,
    eventLogStartRecordId: eventLogRecord.value
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function validateBootIdentitySchema(identity, options = {}) {
  const { requireBootTypeZero = false } = options;
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    return { valid: false, reason: 'BOOT_IDENTITY_INVALID_OBJECT' };
  }
  if (identity.schemaVersion !== 1 || identity.platform !== 'win32' || typeof identity.arch !== 'string' || !identity.arch) {
    return { valid: false, reason: 'BOOT_IDENTITY_UNSUPPORTED_SCHEMA' };
  }
  const kgRecord = parseBoundedRecordId(identity.kernelBootRecordId);
  const elRecord = parseBoundedRecordId(identity.eventLogStartRecordId);
  const kbRecord = parseBoundedRecordId(identity.kernelBootTypeRecordId);
  if (!kgRecord || !elRecord || !kbRecord) {
    return { valid: false, reason: 'BOOT_IDENTITY_INVALID_RECORD_ID' };
  }
  if (!isValidUtcIsoTimestamp(identity.kernelStartTimeUtc)) {
    return { valid: false, reason: 'BOOT_IDENTITY_INVALID_START_TIME' };
  }
  if (!Number.isInteger(identity.kernelBootMode) || identity.kernelBootMode < 0) {
    return { valid: false, reason: 'BOOT_IDENTITY_INVALID_BOOT_MODE' };
  }
  if (!Number.isInteger(identity.kernelBootType) || identity.kernelBootType < 0) {
    return { valid: false, reason: 'BOOT_IDENTITY_MISSING_BOOT_TYPE' };
  }
  if (requireBootTypeZero && (identity.kernelBootMode !== 0 || identity.kernelBootType !== 0)) {
    return { valid: false, reason: `BOOT_TYPE_NOT_COLD_OR_RESTART:${identity.kernelBootType}:${identity.kernelBootMode}` };
  }
  if (identity.prefetchBootId !== null && identity.prefetchBootId !== undefined) {
    if (!Number.isSafeInteger(identity.prefetchBootId) || identity.prefetchBootId < 0) {
      return { valid: false, reason: 'BOOT_IDENTITY_INVALID_PREFETCH_ID' };
    }
  }
  if (typeof identity.bootEpochFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(identity.bootEpochFingerprint)) {
    return { valid: false, reason: 'BOOT_IDENTITY_INVALID_FINGERPRINT' };
  }
  let expectedFp;
  try {
    expectedFp = computeBootEpochFingerprint(identity);
  } catch {
    return { valid: false, reason: 'BOOT_IDENTITY_FINGERPRINT_COMPUTE_FAILED' };
  }
  if (identity.bootEpochFingerprint !== expectedFp) {
    return { valid: false, reason: 'BOOT_IDENTITY_FINGERPRINT_MISMATCH' };
  }

  const kgDiffKb = kbRecord.bigInt >= kgRecord.bigInt ? kbRecord.bigInt - kgRecord.bigInt : kgRecord.bigInt - kbRecord.bigInt;
  const kgDiffEl = elRecord.bigInt >= kgRecord.bigInt ? elRecord.bigInt - kgRecord.bigInt : kgRecord.bigInt - elRecord.bigInt;
  if (kgDiffKb > MAX_CORRELATION_RECORD_SPREAD || kgDiffEl > MAX_CORRELATION_RECORD_SPREAD) {
    return { valid: false, reason: 'BOOT_IDENTITY_RECORD_CORRELATION_INCOHERENT' };
  }

  return {
    valid: true,
    parsed: {
      kernelBootRecordId: kgRecord.raw,
      eventLogStartRecordId: elRecord.raw,
      kernelBootTypeRecordId: kbRecord.raw
    }
  };
}

function querySystemBootIdentity(runExe = defaultRunExe, arch = process.arch) {
  const t0 = Date.now();
  const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR;
  if (!root) {
    throw new Error('BOOT_IDENTITY_UNAVAILABLE: SystemRoot missing');
  }
  const wevtutil = path.join(root, 'System32', 'wevtutil.exe');
  const regExe = path.join(root, 'System32', 'reg.exe');

  let kgXml, kbXml, elXml;
  try {
    kgXml = runExe(wevtutil, [
      'qe', 'System',
      "/q:*[System[(Provider[@Name='Microsoft-Windows-Kernel-General'] and EventID=12)]]",
      '/c:1', '/rd:true', '/f:xml'
    ]);
    kbXml = runExe(wevtutil, [
      'qe', 'System',
      "/q:*[System[(Provider[@Name='Microsoft-Windows-Kernel-Boot'] and EventID=27)]]",
      '/c:1', '/rd:true', '/f:xml'
    ]);
    elXml = runExe(wevtutil, [
      'qe', 'System',
      "/q:*[System[(Provider[@Name='EventLog'] and EventID=6005)]]",
      '/c:1', '/rd:true', '/f:xml'
    ]);
  } catch (err) {
    throw new Error(`BOOT_IDENTITY_UNAVAILABLE: Event log query failed (${err && err.message ? err.message : 'unknown'})`);
  }

  const kg = parseSingleEventXml(kgXml, KERNEL_GENERAL_PROVIDER, 12);
  const kb = parseSingleEventXml(kbXml, KERNEL_BOOT_PROVIDER, 27);
  const el = parseSingleEventXml(elXml, EVENTLOG_PROVIDER, 6005);

  const kernelStartTimeUtc = kg.data.StartTime;
  const kernelBootMode = parseStrictSmallUint(kg.data.BootMode);
  const kernelBootType = parseStrictSmallUint(kb.data.BootType);

  if (!isValidUtcIsoTimestamp(kernelStartTimeUtc) || kernelBootMode === null) {
    throw new Error('BOOT_IDENTITY_UNAVAILABLE: Invalid Kernel-General 12 payload');
  }
  if (kernelBootType === null) {
    throw new Error('BOOT_IDENTITY_UNAVAILABLE: Invalid Kernel-Boot 27 BootType');
  }

  // Coherent event correlation check across the 3 boot providers
  const startMs = Date.parse(kernelStartTimeUtc);
  if (Math.abs(kg.timeCreatedMs - kb.timeCreatedMs) > MAX_CORRELATION_TIME_SKEW_MS ||
      Math.abs(el.timeCreatedMs - kg.timeCreatedMs) > MAX_CORRELATION_TIME_SKEW_MS ||
      Math.abs(startMs - kg.timeCreatedMs) > MAX_CORRELATION_TIME_SKEW_MS) {
    throw new Error('BOOT_IDENTITY_UNAVAILABLE: Boot event timestamps are incoherent across providers');
  }

  let prefetchBootId = null;
  try {
    const regOut = runExe(regExe, [
      'query',
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters',
      '/v', 'BootId'
    ]);
    const m = regOut.match(/BootId\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
    if (m) prefetchBootId = parseInt(m[1], 16);
  } catch {
    prefetchBootId = null;
  }

  const identity = {
    schemaVersion: 1,
    platform: 'win32',
    arch,
    kernelBootRecordId: kg.recordId,
    kernelStartTimeUtc,
    kernelBootMode,
    kernelBootTypeRecordId: kb.recordId,
    kernelBootType,
    eventLogStartRecordId: el.recordId,
    prefetchBootId,
    bootEpochFingerprint: ''
  };
  identity.bootEpochFingerprint = computeBootEpochFingerprint(identity);

  const check = validateBootIdentitySchema(identity, { requireBootTypeZero: false });
  if (!check.valid) {
    throw new Error(`BOOT_IDENTITY_UNAVAILABLE: ${check.reason}`);
  }
  identity.probeDurationMs = Date.now() - t0;
  return identity;
}

function probeWindowsBootIdentity(options = {}) {
  if (options.bootProbe) {
    return options.bootProbe();
  }
  if (process.platform !== 'win32') {
    throw new Error('BOOT_IDENTITY_UNAVAILABLE: Windows Boot Identity requires win32');
  }
  return querySystemBootIdentity(options.runExe || defaultRunExe, process.arch);
}

function defaultCheckPriorAnchorContinuity(prevIdentity, runExe = defaultRunExe) {
  if (process.platform !== 'win32') {
    return { ok: false, reason: 'BOOT_ANCHOR_UNAVAILABLE_NON_WINDOWS' };
  }
  const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR;
  if (!root) {
    return { ok: false, reason: 'BOOT_ANCHOR_UNAVAILABLE_SYSTEMROOT' };
  }
  const prevKgId = parseBoundedRecordId(prevIdentity.kernelBootRecordId);
  const prevElId = parseBoundedRecordId(prevIdentity.eventLogStartRecordId);
  if (!prevKgId || !prevElId) {
    return { ok: false, reason: 'BOOT_ANCHOR_INVALID_RECORD_ID' };
  }
  const wevtutil = path.join(root, 'System32', 'wevtutil.exe');

  // 1. Verify prior Kernel-General Event 12 anchor still exists with identical StartTime and BootMode
  try {
    const anchorXml = runExe(wevtutil, [
      'qe', 'System',
      `/q:*[System[(Provider[@Name='Microsoft-Windows-Kernel-General'] and EventID=12 and EventRecordID=${prevKgId.raw})]]`,
      '/c:1', '/f:xml'
    ]);
    const anchor = parseSingleEventXml(anchorXml, KERNEL_GENERAL_PROVIDER, 12);
    if (anchor.recordIdBigInt !== prevKgId.bigInt ||
        anchor.data.StartTime !== prevIdentity.kernelStartTimeUtc ||
        parseStrictSmallUint(anchor.data.BootMode) !== prevIdentity.kernelBootMode) {
      return { ok: false, reason: 'BOOT_ANCHOR_HISTORY_MISMATCH' };
    }
  } catch {
    return { ok: false, reason: 'BOOT_ANCHOR_MISSING_OR_LOG_CLEARED' };
  }

  // 2. Verify prior EventLog Event 6005 anchor still exists at the exact recorded EventRecordID
  try {
    const elAnchorXml = runExe(wevtutil, [
      'qe', 'System',
      `/q:*[System[(Provider[@Name='EventLog'] and EventID=6005 and EventRecordID=${prevElId.raw})]]`,
      '/c:1', '/f:xml'
    ]);
    const elAnchor = parseSingleEventXml(elAnchorXml, EVENTLOG_PROVIDER, 6005);
    if (elAnchor.recordIdBigInt !== prevElId.bigInt) {
      return { ok: false, reason: 'BOOT_EVENTLOG_ANCHOR_MISMATCH' };
    }
  } catch {
    return { ok: false, reason: 'BOOT_EVENTLOG_ANCHOR_MISSING_OR_LOG_CLEARED' };
  }

  // 3. Reject if any System Event Log clear event (EventID=104) occurred after the previous boot anchor
  try {
    const clearXml = runExe(wevtutil, [
      'qe', 'System',
      `/q:*[System[(Provider[@Name='${EVENTLOG_AUDIT_PROVIDER}'] and EventID=104 and EventRecordID>${prevKgId.raw})]]`,
      '/c:1', '/rd:true', '/f:xml'
    ]);
    if (typeof clearXml === 'string' && clearXml.includes('<Event')) {
      return { ok: false, reason: 'EVENT_LOG_CLEARED_SINCE_PREVIOUS_BOOT' };
    }
  } catch {
    return { ok: false, reason: 'EVENT_LOG_CLEAR_CHECK_FAILED' };
  }

  return { ok: true };
}

function verifyConfirmedNewBoot(prev, cur, options = {}) {
  const prevCheck = validateBootIdentitySchema(prev, { requireBootTypeZero: false });
  if (!prevCheck.valid) {
    return { confirmedNewBoot: false, reason: `PREV_${prevCheck.reason}` };
  }
  const curCheck = validateBootIdentitySchema(cur, { requireBootTypeZero: true });
  if (!curCheck.valid) {
    return { confirmedNewBoot: false, reason: `CUR_${curCheck.reason}` };
  }

  const p = prevCheck.parsed;
  const c = curCheck.parsed;

  if (cur.bootEpochFingerprint === prev.bootEpochFingerprint) {
    return { confirmedNewBoot: false, reason: 'SAME_BOOT_FINGERPRINT' };
  }

  if (BigInt(c.kernelBootRecordId) <= BigInt(p.kernelBootRecordId) ||
      BigInt(c.eventLogStartRecordId) <= BigInt(p.eventLogStartRecordId) ||
      BigInt(c.kernelBootTypeRecordId) <= BigInt(p.kernelBootTypeRecordId) ||
      BigInt(c.kernelBootTypeRecordId) <= BigInt(p.kernelBootRecordId)) {
    return { confirmedNewBoot: false, reason: 'BOOT_IDENTITY_REGRESSION_OR_SAME_BOOT' };
  }

  if (cur.kernelStartTimeUtc === prev.kernelStartTimeUtc) {
    return { confirmedNewBoot: false, reason: 'BOOT_START_TIME_UNCHANGED' };
  }

  if (prev.prefetchBootId !== null && prev.prefetchBootId !== undefined &&
      cur.prefetchBootId !== null && cur.prefetchBootId !== undefined) {
    if (cur.prefetchBootId < prev.prefetchBootId) {
      return { confirmedNewBoot: false, reason: 'PREFETCH_BOOT_ID_REGRESSION' };
    }
  }

  const checkAnchor = options.checkPriorAnchorContinuity || ((prevId) => defaultCheckPriorAnchorContinuity(prevId, options.runExe));
  const continuity = checkAnchor(prev, cur);
  if (!continuity || continuity.ok !== true) {
    return { confirmedNewBoot: false, reason: continuity?.reason || 'BOOT_ANCHOR_CONTINUITY_FAILED' };
  }

  return { confirmedNewBoot: true, reason: 'CONFIRMED_NEW_BOOT' };
}

function hashCommandLine(commandLine) {
  const normalized = typeof commandLine === 'string' ? commandLine.trim().replace(/\s+/g, ' ') : '';
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function queryWindowsProcessIdentity(pid, runExe = defaultRunExe) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { status: 'INDETERMINATE', reason: 'INVALID_PID' };
  }
  let root, env;
  try {
    ({ root, env } = normalizePowershellEnv(process.env));
  } catch (err) {
    return { status: 'INDETERMINATE', reason: err.message };
  }

  const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Pure .NET + [wmi] (no CimCmdlets or ConvertTo-Json module loading) so Windows ARM64/x64 stay fast.
  const psScript = [
    `$ErrorActionPreference = 'Stop'`,
    `function Escape-JsonStr([string]$s) {`,
    `  if ($null -eq $s) { return '' }`,
    `  $sb = [System.Text.StringBuilder]::new($s.Length + 8)`,
    `  for ($i = 0; $i -lt $s.Length; $i++) {`,
    `    $ch = $s[$i]`,
    `    if ($ch -eq '\\') { [void]$sb.Append('\\\\') }`,
    `    elseif ($ch -eq '"') { [void]$sb.Append('\\"') }`,
    `    elseif ($ch -eq [char]13) { [void]$sb.Append('\\r') }`,
    `    elseif ($ch -eq [char]10) { [void]$sb.Append('\\n') }`,
    `    elseif ($ch -eq [char]9) { [void]$sb.Append('\\t') }`,
    `    elseif ([int]$ch -lt 32) { [void]$sb.Append(('\\u{0:x4}' -f [int]$ch)) }`,
    `    else { [void]$sb.Append($ch) }`,
    `  }`,
    `  return $sb.ToString()`,
    `}`,
    `$targetPid = ${pid}`,
    `try {`,
    `  $p = [System.Diagnostics.Process]::GetProcessById($targetPid)`,
    `  $ft = $p.StartTime.ToFileTimeUtc().ToString()`,
    `} catch {`,
    `  $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException } else { $_.Exception }`,
    `  if ($inner -is [System.ArgumentException] -or $_.Exception.Message -match 'is not running|Cannot find a process with the process identifier|No process is associated') {`,
    `    [Console]::Out.WriteLine('{"status":"ABSENT"}')`,
    `    exit 0`,
    `  }`,
    `  [Console]::Out.WriteLine('{"status":"INDETERMINATE","reason":"GET_PROCESS_FAILED"}')`,
    `  exit 0`,
    `}`,
    `try {`,
    `  $c = [wmi]"Win32_Process.Handle='$targetPid'"`,
    `  if (-not $c -or [int]$c.ProcessId -ne $targetPid) {`,
    `    [Console]::Out.WriteLine('{"status":"ABSENT"}')`,
    `    exit 0`,
    `  }`,
    `  $ppid = [int]$c.ParentProcessId`,
    `  $exe = if ($null -ne $c.ExecutablePath) { Escape-JsonStr ([string]$c.ExecutablePath) } else { '' }`,
    `  $cmd = if ($null -ne $c.CommandLine) { Escape-JsonStr ([string]$c.CommandLine) } else { '' }`,
    `  [Console]::Out.WriteLine(('{"status":"FOUND","pid":' + [int]$p.Id + ',"creationFileTime":"' + $ft + '","parentPid":' + $ppid + ',"executablePath":"' + $exe + '","commandLine":"' + $cmd + '"}'))`,
    `} catch {`,
    `  $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException } else { $_.Exception }`,
    `  if ($inner.Message -match 'Not found' -or $_.Exception.Message -match 'Not found') {`,
    `    [Console]::Out.WriteLine('{"status":"ABSENT"}')`,
    `    exit 0`,
    `  }`,
    `  [Console]::Out.WriteLine('{"status":"INDETERMINATE","reason":"CIM_QUERY_FAILED"}')`,
    `}`
  ].join('\n');

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  let out;
  try {
    out = runExe(powershell, ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-EncodedCommand', encoded], 30000, env);
  } catch {
    return { status: 'INDETERMINATE', reason: 'PROCESS_QUERY_EXEC_FAILED' };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(out || '').trim());
  } catch {
    return { status: 'INDETERMINATE', reason: 'PROCESS_QUERY_MALFORMED_OUTPUT' };
  }

  if (parsed.status === 'ABSENT') {
    return { status: 'ABSENT' };
  }
  if (parsed.status !== 'FOUND' || !isValidFileTimeString(parsed.creationFileTime) || parsed.pid !== pid) {
    return { status: 'INDETERMINATE', reason: parsed.reason || 'PROCESS_QUERY_INCOMPLETE' };
  }

  return {
    status: 'FOUND',
    pid: parsed.pid,
    creationFileTime: parsed.creationFileTime,
    parentPid: Number.isInteger(parsed.parentPid) && parsed.parentPid >= 0 ? parsed.parentPid : null,
    executablePath: typeof parsed.executablePath === 'string' ? parsed.executablePath : '',
    commandLineHash: hashCommandLine(parsed.commandLine)
  };
}

function probeProcessIdentity(pid, options = {}) {
  if (options.processProbe) {
    return options.processProbe(pid);
  }
  if (process.platform === 'win32') {
    return queryWindowsProcessIdentity(pid, options.runExe || defaultRunExe);
  }
  return { status: 'INDETERMINATE', reason: 'NON_WINDOWS_REQUIRES_INJECTED_PROBE' };
}

function probeSelfProcessIdentity(options = {}) {
  if (options.selfProcessProbe) {
    return options.selfProcessProbe();
  }
  if (process.platform === 'win32') {
    const probed = queryWindowsProcessIdentity(process.pid, options.runExe || defaultRunExe);
    if (probed.status !== 'FOUND') {
      throw new Error(`PROCESS_IDENTITY_UNAVAILABLE: ${probed.reason || probed.status}`);
    }
    return {
      pid: probed.pid,
      creationFileTime: probed.creationFileTime,
      parentPid: probed.parentPid,
      executablePath: probed.executablePath,
      commandLineHash: probed.commandLineHash
    };
  }
  throw new Error('PROCESS_IDENTITY_UNAVAILABLE: Self process probe requires win32');
}

function normalizeExePathForCompare(p) {
  if (typeof p !== 'string') return '';
  const trimmed = p.trim();
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function classifyProcessIdentity(expectedProc, probedResult) {
  if (!expectedProc || typeof expectedProc !== 'object' ||
      !Number.isInteger(expectedProc.pid) || expectedProc.pid <= 0 ||
      !isValidFileTimeString(expectedProc.creationFileTime)) {
    return { status: 'INDETERMINATE', reason: 'INVALID_EXPECTED_PROCESS_RECORD' };
  }
  if (!probedResult || typeof probedResult !== 'object') {
    return { status: 'INDETERMINATE', reason: 'PROCESS_QUERY_EMPTY' };
  }
  if (probedResult.status === 'INDETERMINATE') {
    return { status: 'INDETERMINATE', reason: probedResult.reason || 'PROCESS_STATUS_INDETERMINATE' };
  }
  if (probedResult.status === 'ABSENT') {
    return { status: 'PROCESS_ABSENT' };
  }
  if (probedResult.status !== 'FOUND' || !isValidFileTimeString(probedResult.creationFileTime)) {
    return { status: 'INDETERMINATE', reason: 'PROCESS_QUERY_INVALID_FOUND_PAYLOAD' };
  }

  // Same 64-bit kernel creation identity is NEVER treated as PID reuse.
  if (probedResult.creationFileTime === expectedProc.creationFileTime) {
    if (expectedProc.executablePath && probedResult.executablePath &&
        normalizeExePathForCompare(expectedProc.executablePath) !== normalizeExePathForCompare(probedResult.executablePath)) {
      return { status: 'INDETERMINATE', reason: 'SAME_CREATION_TIME_EXECUTABLE_MISMATCH' };
    }
    if (expectedProc.commandLineHash && probedResult.commandLineHash &&
        expectedProc.commandLineHash !== probedResult.commandLineHash) {
      return { status: 'INDETERMINATE', reason: 'SAME_CREATION_TIME_CMDLINE_MISMATCH' };
    }
    return { status: 'SAME_PROCESS_STILL_ALIVE', process: probedResult };
  }

  return { status: 'PID_REUSED_BY_UNRELATED_PROCESS', process: probedResult };
}

module.exports = {
  FILETIME_REGEX,
  RECORD_ID_REGEX,
  parseBoundedRecordId,
  parseStrictSmallUint,
  isValidFileTimeString,
  isValidUtcIsoTimestamp,
  parseSingleEventXml,
  computeBootEpochFingerprint,
  validateBootIdentitySchema,
  querySystemBootIdentity,
  probeWindowsBootIdentity,
  defaultCheckPriorAnchorContinuity,
  verifyConfirmedNewBoot,
  hashCommandLine,
  queryWindowsProcessIdentity,
  probeProcessIdentity,
  probeSelfProcessIdentity,
  classifyProcessIdentity
};
