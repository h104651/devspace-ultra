const { execFileSync } = require('child_process');
const crypto = require('crypto');

function runExe(exe, args) {
  return execFileSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
}

function parseXmlTag(xml, regex) {
  const m = xml.match(regex);
  return m ? m[1] : null;
}

function probeBootIdentity() {
  const t0 = Date.now();
  const kgXml = runExe('wevtutil.exe', [
    'qe', 'System',
    "/q:*[System[(Provider[@Name='Microsoft-Windows-Kernel-General'] and EventID=12)]]",
    '/c:1', '/rd:true', '/f:xml'
  ]);
  const kbXml = runExe('wevtutil.exe', [
    'qe', 'System',
    "/q:*[System[(Provider[@Name='Microsoft-Windows-Kernel-Boot'] and EventID=27)]]",
    '/c:1', '/rd:true', '/f:xml'
  ]);
  const elXml = runExe('wevtutil.exe', [
    'qe', 'System',
    "/q:*[System[(Provider[@Name='EventLog'] and EventID=6005)]]",
    '/c:1', '/rd:true', '/f:xml'
  ]);
  let prefetchBootId = null;
  try {
    const regOut = runExe('reg.exe', [
      'query',
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters',
      '/v', 'BootId'
    ]);
    const m = regOut.match(/BootId\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
    if (m) prefetchBootId = parseInt(m[1], 16);
  } catch {}

  const kernelBootRecordId = Number(parseXmlTag(kgXml, /<EventRecordID>(\d+)<\/EventRecordID>/));
  const kernelStartTimeUtc = parseXmlTag(kgXml, /<Data Name='StartTime'>([^<]+)<\/Data>/);
  const kernelBootMode = Number(parseXmlTag(kgXml, /<Data Name='BootMode'>(\d+)<\/Data>/));
  const kernelBootTypeRecordId = Number(parseXmlTag(kbXml, /<EventRecordID>(\d+)<\/EventRecordID>/));
  const kernelBootType = Number(parseXmlTag(kbXml, /<Data Name='BootType'>(\d+)<\/Data>/));
  const eventLogStartRecordId = Number(parseXmlTag(elXml, /<EventRecordID>(\d+)<\/EventRecordID>/));

  const canonical = JSON.stringify({
    kernelBootRecordId,
    kernelStartTimeUtc,
    kernelBootMode,
    eventLogStartRecordId
  });
  const bootEpochFingerprint = crypto.createHash('sha256').update(canonical).digest('hex');

  return {
    schemaVersion: 1,
    platform: process.platform,
    arch: process.arch,
    kernelBootRecordId,
    kernelStartTimeUtc,
    kernelBootMode,
    kernelBootTypeRecordId,
    kernelBootType,
    eventLogStartRecordId,
    prefetchBootId,
    bootEpochFingerprint,
    probeDurationMs: Date.now() - t0
  };
}

function probeProcessCreationIdentity(pid) {
  const psScript = [
    `$p = Get-Process -Id ${pid} -ErrorAction Stop`,
    `$c = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop`,
    `[Console]::Out.WriteLine((@{ pid = $p.Id; creationFileTime = $p.StartTime.ToFileTimeUtc().ToString(); parentPid = [int]$c.ParentProcessId; executablePath = $c.ExecutablePath; commandLineHash = [BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$c.CommandLine))).Replace('-','').ToLowerInvariant() } | ConvertTo-Json -Compress))`
  ].join('; ');
  const out = runExe('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript]);
  return JSON.parse(out.trim());
}

const boot1 = probeBootIdentity();
const boot2 = probeBootIdentity();
const procSelf = probeProcessCreationIdentity(process.pid);
console.log('Boot Identity Probe #1:', JSON.stringify(boot1, null, 2));
console.log('Boot Identity Stable Across Calls:', boot1.bootEpochFingerprint === boot2.bootEpochFingerprint);
console.log('Process Creation Identity (self):', JSON.stringify(procSelf, null, 2));
