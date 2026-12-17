import {
  CpuArchitecture,
  DEFAULT_MAX_EVIDENCE_AGE_MS,
  RunnerDescriptor,
  RunnerInventorySummary,
  RunnerIsolationTier,
  RunnerRegistrationInput,
  RunnerToolchainEntry,
  buildRunnerInventory,
  inspectRunnerExecutable,
  isRunnerSecurityEvidenceFresh
} from './runner-inventory';

export interface RunnerSelectionRequest {
  capability: string;
  requiredTier?: RunnerIsolationTier;
  expectedPolicyRevision: string;
  allowCompatibility?: boolean;
  requireFullSecuritySandbox?: boolean;
}

export interface RunnerSelectionResult {
  runner: RunnerDescriptor;
  executablePath?: string;
  policyRevision: string;
  fallbackUsed: false;
}

/**
 * Selects only admitted runners bound to an explicit policy revision.
 * Fails closed when a runner fails negative security acceptance — never auto-falls back to host execution.
 */
export class RunnerManager {
  private readonly inventory: RunnerInventorySummary;
  private readonly runnerExecutablePaths = new Map<string, string>();
  private readonly maxEvidenceAgeMs: number;
  private readonly nowFn: () => number;

  constructor(options: {
    hostArchitecture?: CpuArchitecture;
    runners: readonly RunnerRegistrationInput[];
    toolchains?: Record<string, RunnerToolchainEntry>;
    externalPolicyFingerprint?: string;
    trustedReportDirs?: readonly string[];
    maxEvidenceAgeMs?: number;
    now?: () => number;
  }) {
    this.maxEvidenceAgeMs = options.maxEvidenceAgeMs ?? DEFAULT_MAX_EVIDENCE_AGE_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.inventory = buildRunnerInventory({
      ...options,
      maxEvidenceAgeMs: this.maxEvidenceAgeMs,
      now: this.nowFn()
    });
    for (const r of options.runners) {
      if (r?.runnerId && r.executablePath && inspectRunnerExecutable(r.executablePath).valid) {
        this.runnerExecutablePaths.set(r.runnerId, r.executablePath);
      }
    }
  }

  public getInventory(): RunnerInventorySummary {
    return this.inventory;
  }

  public getPolicyRevision(): string {
    return this.inventory.policyRevision;
  }

  public getRunnerExecutablePath(runnerId: string): string | undefined {
    return this.runnerExecutablePaths.get(runnerId);
  }

  public selectRunner(request: RunnerSelectionRequest): RunnerSelectionResult {
    if (!request || typeof request.expectedPolicyRevision !== 'string' ||
        !/^[a-f0-9]{32}$/.test(request.expectedPolicyRevision) ||
        request.expectedPolicyRevision !== this.inventory.policyRevision) {
      throw new Error('RUNNER_POLICY_REVISION_MISMATCH: Active runner inventory does not match expected policyRevision.');
    }

    if (request.requireFullSecuritySandbox === true && request.requiredTier && request.requiredTier !== 'strict_appcontainer') {
      throw new Error('RUNNER_FULL_SANDBOX_REQUIRED: Job Object or compatibility runners cannot satisfy full security sandbox.');
    }
    if (request.allowCompatibility === true && request.requiredTier !== 'compatibility_runner') {
      throw new Error('RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED: Compatibility authorization requires explicit requiredTier=compatibility_runner.');
    }
    if (request.requiredTier === 'compatibility_runner' && request.allowCompatibility !== true) {
      throw new Error('RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED: Compatibility tier requires independent allowCompatibility authorization.');
    }

    // Never fall back to a weaker tier when requiredTier is omitted: bind to strict_appcontainer.
    const effectiveTier: RunnerIsolationTier = request.requiredTier ?? 'strict_appcontainer';
    const now = this.nowFn();

    const tierFilter = (r: RunnerDescriptor): boolean => {
      if (!r.capabilities.includes(request.capability)) return false;
      if (r.tier !== effectiveTier) return false;
      if (effectiveTier === 'compatibility_runner' && request.allowCompatibility !== true) return false;
      if (request.requireFullSecuritySandbox === true && r.tier !== 'strict_appcontainer') return false;
      return true;
    };

    const matching = this.inventory.runners.filter(tierFilter);
    const admitted = matching.filter(r =>
      r.securityStatus === 'ADMITTED' &&
      r.negativeSecurityAccepted === true &&
      !!r.securityEvidence &&
      isRunnerSecurityEvidenceFresh(r.securityEvidence, now, this.maxEvidenceAgeMs) &&
      r.cpuArchitecture !== 'unknown' &&
      r.jobObjectEnforced === true &&
      (r.tier !== 'strict_appcontainer' || (r.isFullSecuritySandbox === true && typeof r.appContainerSid === 'string' && /^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$/.test(r.appContainerSid))) &&
      (r.tier !== 'compatibility_runner' || r.compatibilityAuthorized === true)
    );

    if (admitted.length === 0) {
      const blocked = matching.filter(r => r.securityStatus === 'BLOCKED');
      if (blocked.length > 0) {
        const reasons = blocked.map(b => `${b.runnerId}:${b.blockReason || 'BLOCKED'}`).join(',');
        throw new Error(`RUNNER_SECURITY_GATE_BLOCKED: Refusing unsafe host fallback (${reasons}).`);
      }
      const expired = matching.filter(r => r.securityStatus === 'ADMITTED' && (!r.securityEvidence || !isRunnerSecurityEvidenceFresh(r.securityEvidence, now, this.maxEvidenceAgeMs)));
      if (expired.length > 0) {
        throw new Error('RUNNER_SECURITY_EVIDENCE_EXPIRED: Runner security evidence has expired.');
      }
      if (request.requireFullSecuritySandbox === true) {
        throw new Error('RUNNER_FULL_SANDBOX_REQUIRED: Job Object or compatibility runners cannot satisfy full security sandbox.');
      }
      throw new Error(`RUNNER_NOT_ELIGIBLE: No admitted runner available for capability ${request.capability} at tier ${effectiveTier}.`);
    }

    const chosen = admitted[0];
    const executablePath = this.runnerExecutablePaths.get(chosen.runnerId);
    const liveProbe = inspectRunnerExecutable(executablePath);
    if (!executablePath || !liveProbe.valid || !chosen.executableSha256 || liveProbe.sha256 !== chosen.executableSha256) {
      throw new Error('RUNNER_SECURITY_GATE_BLOCKED: Runner executable missing or digest changed on disk.');
    }

    return {
      runner: chosen,
      executablePath,
      policyRevision: this.inventory.policyRevision,
      fallbackUsed: false
    };
  }
}
