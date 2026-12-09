import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type CpuArchitecture = 'arm64' | 'x64' | 'x86' | 'unknown';
export type RunnerIsolationTier = 'strict_appcontainer' | 'isolated_build' | 'compatibility_runner';
export type RunnerSecurityStatus = 'ADMITTED' | 'BLOCKED';

export interface RunnerToolchainEntry {
  available: boolean;
  version?: string;
  executablePath?: string;
  cpuArchitecture: CpuArchitecture;
}

export interface RunnerRegistrationInput {
  runnerId: string;
  tier: RunnerIsolationTier;
  executablePath?: string;
  version?: string;
  cpuArchitecture?: CpuArchitecture;
  appContainerSid?: string;
  jobObjectEnforced?: boolean;
  negativeSecurityAccepted?: boolean;
  blockReason?: string;
  capabilities: readonly string[];
}

export interface RunnerDescriptor {
  runnerId: string;
  tier: RunnerIsolationTier;
  version?: string;
  cpuArchitecture: CpuArchitecture;
  isArm64Native: boolean;
  /** True ONLY for verified Strict AppContainer; Job Object / compatibility runners are ALWAYS false. */
  isFullSecuritySandbox: boolean;
  jobObjectEnforced: boolean;
  negativeSecurityAccepted: boolean;
  securityStatus: RunnerSecurityStatus;
  blockReason?: string;
  capabilities: readonly string[];
}

export interface RunnerInventorySummary {
  hostArchitecture: CpuArchitecture;
  policyRevision: string;
  runners: readonly RunnerDescriptor[];
  toolchains: Readonly<Record<string, RunnerToolchainEntry>>;
  capturedAt: number;
}

const APP_CONTAINER_SID_RE = /^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$/;

export function normalizeCpuArchitecture(arch: string | undefined): CpuArchitecture {
  if (!arch) return 'unknown';
  const low = arch.toLowerCase();
  if (low === 'arm64' || low === 'aarch64') return 'arm64';
  if (low === 'x64' || low === 'x86_64' || low === 'amd64') return 'x64';
  if (low === 'x86' || low === 'ia32' || low === 'i386') return 'x86';
  return 'unknown';
}

export function inspectPeMachineArchitecture(filePath: string): CpuArchitecture {
  if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return 'unknown';
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 64) return 'unknown';
    fd = fs.openSync(filePath, 'r');
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) !== 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) {
      return 'unknown';
    }
    const peOffset = dos.readUInt32LE(60);
    if (peOffset < 64 || peOffset + 6 > stat.size) return 'unknown';
    const pe = Buffer.alloc(6);
    if (fs.readSync(fd, pe, 0, 6, peOffset) !== 6 || pe.toString('ascii', 0, 4) !== 'PE\0\0') {
      return 'unknown';
    }
    const machine = pe.readUInt16LE(4);
    if (machine === 0xaa64) return 'arm64';
    if (machine === 0x8664) return 'x64';
    if (machine === 0x014c) return 'x86';
    return 'unknown';
  } catch {
    return 'unknown';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function classifyRunnerDescriptor(
  input: RunnerRegistrationInput,
  hostArch: CpuArchitecture = normalizeCpuArchitecture(os.arch())
): RunnerDescriptor {
  if (!input || typeof input.runnerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(input.runnerId)) {
    throw new Error('RUNNER_DESCRIPTOR_INVALID');
  }
  const detectedArch = input.cpuArchitecture
    ? normalizeCpuArchitecture(input.cpuArchitecture)
    : (input.executablePath ? inspectPeMachineArchitecture(input.executablePath) : hostArch);
  const cpuArchitecture = detectedArch === 'unknown' ? hostArch : detectedArch;
  const isArm64Native = cpuArchitecture === 'arm64';
  const capabilities = Object.freeze(Array.from(new Set(input.capabilities.filter(c => typeof c === 'string' && c.length > 0))));
  const jobObjectEnforced = input.jobObjectEnforced === true;
  const negativeSecurityAccepted = input.negativeSecurityAccepted === true;

  let securityStatus: RunnerSecurityStatus = 'ADMITTED';
  let blockReason: string | undefined = input.blockReason;
  let isFullSecuritySandbox = false;

  if (capabilities.length === 0) {
    securityStatus = 'BLOCKED';
    blockReason = blockReason || 'RUNNER_NO_CAPABILITIES';
  } else if (!negativeSecurityAccepted) {
    securityStatus = 'BLOCKED';
    blockReason = blockReason || 'RUNNER_NEGATIVE_SECURITY_ACCEPTANCE_REQUIRED';
  }

  if (input.tier === 'strict_appcontainer') {
    const validSid = typeof input.appContainerSid === 'string' && APP_CONTAINER_SID_RE.test(input.appContainerSid);
    if (!validSid) {
      securityStatus = 'BLOCKED';
      blockReason = blockReason || 'RUNNER_APPCONTAINER_SID_MISSING';
    } else if (!jobObjectEnforced) {
      securityStatus = 'BLOCKED';
      blockReason = blockReason || 'RUNNER_JOB_OBJECT_REQUIRED';
    } else if (hostArch === 'arm64' && !isArm64Native) {
      securityStatus = 'BLOCKED';
      blockReason = blockReason || 'RUNNER_STRICT_APPCONTAINER_REQUIRES_ARM64_NATIVE';
    } else if (securityStatus === 'ADMITTED') {
      isFullSecuritySandbox = true;
    }
  } else if (input.tier === 'isolated_build') {
    // Explicit hard guarantee: Job Object / restricted token containment is NEVER a complete security sandbox.
    isFullSecuritySandbox = false;
    if (!jobObjectEnforced && securityStatus === 'ADMITTED') {
      securityStatus = 'BLOCKED';
      blockReason = blockReason || 'RUNNER_JOB_OBJECT_REQUIRED';
    }
  } else if (input.tier === 'compatibility_runner') {
    // Compatibility (e.g. x64/x86 emulation on ARM64) is never a complete security sandbox.
    isFullSecuritySandbox = false;
  } else {
    throw new Error('RUNNER_TIER_INVALID');
  }

  return Object.freeze({
    runnerId: input.runnerId,
    tier: input.tier,
    ...(input.version ? { version: input.version } : {}),
    cpuArchitecture,
    isArm64Native,
    isFullSecuritySandbox,
    jobObjectEnforced,
    negativeSecurityAccepted,
    securityStatus,
    ...(blockReason ? { blockReason } : {}),
    capabilities
  });
}

export function computeRunnerInventoryRevision(input: {
  hostArchitecture: CpuArchitecture;
  runners: readonly RunnerDescriptor[];
  toolchains: Readonly<Record<string, RunnerToolchainEntry>>;
  externalPolicyFingerprint?: string;
}): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      hostArchitecture: input.hostArchitecture,
      externalPolicyFingerprint: input.externalPolicyFingerprint || null,
      runners: input.runners,
      toolchains: Object.keys(input.toolchains).sort().reduce<Record<string, RunnerToolchainEntry>>((acc, k) => {
        const entry = input.toolchains[k];
        acc[k] = {
          available: entry.available,
          version: entry.version,
          cpuArchitecture: entry.cpuArchitecture
        };
        return acc;
      }, {})
    }))
    .digest('hex')
    .slice(0, 32);
}

export function buildRunnerInventory(options: {
  hostArchitecture?: CpuArchitecture;
  runners: readonly RunnerRegistrationInput[];
  toolchains?: Record<string, RunnerToolchainEntry>;
  externalPolicyFingerprint?: string;
}): RunnerInventorySummary {
  const hostArchitecture = options.hostArchitecture || normalizeCpuArchitecture(os.arch());
  const runners = Object.freeze(options.runners.map(r => classifyRunnerDescriptor(r, hostArchitecture)));
  const toolchains: Record<string, RunnerToolchainEntry> = {};
  for (const [k, v] of Object.entries(options.toolchains || {})) {
    toolchains[k] = Object.freeze({
      available: !!v.available,
      ...(v.version ? { version: v.version } : {}),
      cpuArchitecture: v.cpuArchitecture || 'unknown'
    });
  }
  const policyRevision = computeRunnerInventoryRevision({
    hostArchitecture,
    runners,
    toolchains,
    externalPolicyFingerprint: options.externalPolicyFingerprint
  });
  return Object.freeze({
    hostArchitecture,
    policyRevision,
    runners,
    toolchains: Object.freeze(toolchains),
    capturedAt: Date.now()
  });
}

export function sanitizeRunnerInventory(input: unknown): RunnerInventorySummary | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as any;
  if (typeof raw.policyRevision !== 'string' || !/^[a-f0-9]{32}$/.test(raw.policyRevision) ||
      !Array.isArray(raw.runners) || raw.runners.length > 32) {
    return undefined;
  }
  const hostArchitecture = normalizeCpuArchitecture(raw.hostArchitecture);
  const runners: RunnerDescriptor[] = [];
  for (const r of raw.runners) {
    if (!r || typeof r !== 'object' || typeof r.runnerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(r.runnerId) ||
        !['strict_appcontainer', 'isolated_build', 'compatibility_runner'].includes(r.tier) ||
        !['ADMITTED', 'BLOCKED'].includes(r.securityStatus) || !Array.isArray(r.capabilities) || r.capabilities.length > 32) {
      return undefined;
    }
    const cpuArch = normalizeCpuArchitecture(r.cpuArchitecture);
    // Re-enforce hard invariant: only verified strict_appcontainer may ever claim full security sandbox;
    // Job Object / compatibility runners are ALWAYS false, and unaccepted runners remain BLOCKED.
    const accepted = r.negativeSecurityAccepted === true;
    const isFullSandbox = r.tier === 'strict_appcontainer' && r.isFullSecuritySandbox === true && accepted && r.securityStatus === 'ADMITTED';
    const status: RunnerSecurityStatus = accepted ? r.securityStatus : 'BLOCKED';
    runners.push(Object.freeze({
      runnerId: r.runnerId,
      tier: r.tier,
      ...(typeof r.version === 'string' && r.version.length <= 64 ? { version: r.version } : {}),
      cpuArchitecture: cpuArch,
      isArm64Native: cpuArch === 'arm64',
      isFullSecuritySandbox: isFullSandbox,
      jobObjectEnforced: r.jobObjectEnforced === true,
      negativeSecurityAccepted: accepted,
      securityStatus: status,
      ...(status === 'BLOCKED' && typeof r.blockReason === 'string' && r.blockReason.length <= 128 ? { blockReason: r.blockReason } : {}),
      capabilities: Object.freeze(r.capabilities.filter((c: any) => typeof c === 'string' && c.length <= 64).slice(0, 32))
    }));
  }
  const toolchains: Record<string, RunnerToolchainEntry> = {};
  if (raw.toolchains && typeof raw.toolchains === 'object' && !Array.isArray(raw.toolchains)) {
    for (const key of Object.keys(raw.toolchains).slice(0, 24)) {
      if (!/^[a-z0-9_.-]{1,32}$/i.test(key)) continue;
      const t = raw.toolchains[key];
      if (!t || typeof t !== 'object') continue;
      toolchains[key] = Object.freeze({
        available: t.available === true,
        ...(typeof t.version === 'string' && t.version.length <= 64 ? { version: t.version } : {}),
        cpuArchitecture: normalizeCpuArchitecture(t.cpuArchitecture)
      });
    }
  }
  return Object.freeze({
    hostArchitecture,
    policyRevision: raw.policyRevision,
    runners: Object.freeze(runners),
    toolchains: Object.freeze(toolchains),
    capturedAt: typeof raw.capturedAt === 'number' && Number.isSafeInteger(raw.capturedAt) ? raw.capturedAt : Date.now()
  });
}
