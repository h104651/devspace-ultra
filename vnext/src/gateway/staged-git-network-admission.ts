import { GitNetworkIntent, parseGitNetworkIntent } from '../local-agent/git-network-intent';

export interface StagedGitNetworkRuleRemote {
  id: string;
  branches: readonly string[];
  operations: readonly GitNetworkIntent['operation'][];
}

export interface StagedGitNetworkRule {
  actorId: string;
  targetDeviceId: string;
  projectId: string;
  remotes: readonly StagedGitNetworkRuleRemote[];
}

const VALID_OPERATIONS: readonly GitNetworkIntent['operation'][] = ['git_fetch', 'git_pull_ff', 'git_push'];

function exact(value: any, keys: string[]): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function approvedBranchName(branch: unknown): string {
  if (typeof branch !== 'string' || branch.length > 128 ||
      !/^(?:feat|feature|fix|chore|test)\/[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/.test(branch) ||
      branch.split('/').some(p => /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(p))) {
    throw new Error('STAGED_GIT_NETWORK_CONFIGURATION_DENIED');
  }
  return branch;
}

export function parseStagedGitNetworkRequest(value: any) {
  if (!exact(value, ['targetDeviceId', 'clientRequestId', 'intent']) ||
      typeof value.targetDeviceId !== 'string' || !/^[a-z0-9_-]{3,64}$/.test(value.targetDeviceId) ||
      typeof value.clientRequestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value.clientRequestId)) {
    throw new Error('STAGED_GIT_NETWORK_REQUEST_DENIED');
  }
  return {
    targetDeviceId: value.targetDeviceId,
    clientRequestId: value.clientRequestId,
    intent: parseGitNetworkIntent(value.intent)
  };
}

export function normalizeStagedGitNetworkRules(input: unknown): StagedGitNetworkRule[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length < 1 || input.length > 128) {
    throw new Error('STAGED_GIT_NETWORK_CONFIGURATION_DENIED');
  }
  const seen = new Set<string>();
  return input.map(rule => {
    if (!exact(rule, ['actorId', 'targetDeviceId', 'projectId', 'remotes']) ||
        typeof rule.actorId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(rule.actorId) ||
        typeof rule.targetDeviceId !== 'string' || !/^[a-z0-9_-]{3,64}$/.test(rule.targetDeviceId) ||
        typeof rule.projectId !== 'string' || !/^[a-z0-9_.-]{1,128}$/.test(rule.projectId) ||
        !Array.isArray(rule.remotes) || rule.remotes.length < 1 || rule.remotes.length > 16) {
      throw new Error('STAGED_GIT_NETWORK_CONFIGURATION_DENIED');
    }
    const key = JSON.stringify([rule.actorId, rule.targetDeviceId, rule.projectId]);
    if (seen.has(key)) {
      throw new Error('STAGED_GIT_NETWORK_CONFIGURATION_DENIED');
    }
    seen.add(key);

    const seenRemotes = new Set<string>();
    const remotes = rule.remotes.map((remote: any) => {
      if (!exact(remote, ['id', 'branches', 'operations']) ||
          typeof remote.id !== 'string' || !/^[a-z0-9_.-]{1,128}$/.test(remote.id) ||
          seenRemotes.has(remote.id) ||
          !Array.isArray(remote.branches) || remote.branches.length < 1 || remote.branches.length > 32 ||
          !Array.isArray(remote.operations) || remote.operations.length < 1 ||
          remote.operations.some((op: any) => !VALID_OPERATIONS.includes(op))) {
        throw new Error('STAGED_GIT_NETWORK_CONFIGURATION_DENIED');
      }
      seenRemotes.add(remote.id);
      const branches = remote.branches.map(approvedBranchName);
      if (new Set(branches).size !== branches.length || new Set(remote.operations).size !== remote.operations.length) {
        throw new Error('STAGED_GIT_NETWORK_CONFIGURATION_DENIED');
      }
      return Object.freeze({
        id: remote.id,
        branches: Object.freeze(branches),
        operations: Object.freeze([...remote.operations])
      });
    });

    return Object.freeze({
      actorId: rule.actorId,
      targetDeviceId: rule.targetDeviceId,
      projectId: rule.projectId,
      remotes: Object.freeze(remotes)
    });
  });
}

export function permitsGitNetwork(rule: StagedGitNetworkRule | undefined, intent: GitNetworkIntent): boolean {
  if (!rule || rule.projectId !== intent.projectId) return false;
  const matching = rule.remotes.filter(r => r.id === intent.remoteId);
  if (matching.length !== 1) return false;
  const remote = matching[0];
  return remote.branches.includes(intent.branch) && remote.operations.includes(intent.operation);
}
