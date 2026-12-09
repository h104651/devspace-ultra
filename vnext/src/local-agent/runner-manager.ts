import {
  CpuArchitecture,
  RunnerDescriptor,
  RunnerInventorySummary,
  RunnerIsolationTier,
  RunnerRegistrationInput,
  RunnerToolchainEntry,
  buildRunnerInventory,
  inspectRunnerExecutable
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

  constructor(options: {
    hostArchitecture?: CpuArchitecture;
    runners: readonly RunnerRegistrationInput[];
    toolchains?: Record<string, RunnerToolchainEntry>;
    externalPolicyFingerprint?: string;
  }) {
    this.inventory = buildRunnerInventory(options);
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

    const tierFilter = (r: RunnerDescriptor): boolean => {
      if (!r.capabilities.includes(request.capability)) return false;
      if (request.requiredTier && r.tier !== request.requiredTier) return false;
      if (!request.requiredTier && r.tier === 'compatibility_runner' && request.allowCompatibility !== true) return false;
      if (request.requireFullSecuritySandbox === true && !r.isFullSecuritySandbox) return false;
      return true;
    };

    const matching = this.inventory.runners.filter(tierFilter);
    const admitted = matching.filter(r =>
      r.securityStatus === 'ADMITTED' &&
      r.negativeSecurityAccepted === true &&
      !!r.securityEvidence &&
      r.cpuArchitecture !== 'unknown' &&
      r.jobObjectEnforced === true
    );

    if (admitted.length === 0) {
      const blocked = matching.filter(r => r.securityStatus === 'BLOCKED');
      if (blocked.length > 0) {
        const reasons = blocked.map(b => `${b.runnerId}:${b.blockReason || 'BLOCKED'}`).join(',');
        throw new Error(`RUNNER_SECURITY_GATE_BLOCKED: Refusing unsafe host fallback (${reasons}).`);
      }
      if (request.requireFullSecuritySandbox === true) {
        throw new Error('RUNNER_FULL_SANDBOX_REQUIRED: Job Object or compatibility runners cannot satisfy full security sandbox.');
      }
      throw new Error(`RUNNER_NOT_ELIGIBLE: No admitted runner available for capability ${request.capability}.`);
    }

    // Prefer strict_appcontainer > isolated_build > compatibility_runner
    const rank: Record<RunnerIsolationTier, number> = {
      strict_appcontainer: 0,
      isolated_build: 1,
      compatibility_runner: 2
    };
    const sorted = [...admitted].sort((a, b) => rank[a.tier] - rank[b.tier]);
    const chosen = sorted[0];

    return {
      runner: chosen,
      ...(this.runnerExecutablePaths.has(chosen.runnerId) ? { executablePath: this.runnerExecutablePaths.get(chosen.runnerId) } : {}),
      policyRevision: this.inventory.policyRevision,
      fallbackUsed: false
    };
  }
}
