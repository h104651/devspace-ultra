import { parseGitBranchIntent, GitBranchIntent } from '../src/local-agent/git-write-intent';
export { parseGitBranchIntent, GitBranchIntent } from '../src/local-agent/git-write-intent';

export type GitBranchSnapshot = {
  currentBranch: string;
  head: string;
  clean: boolean;
  operationInProgress: boolean;
  targetHead: string | null;
  targetCheckedOutElsewhere: boolean;
};

function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

// Exact locally approved target names only. No caller-provided policy,
// wildcard expansion, detached HEAD, dirty switch, implicit branch creation,
// overwriting refs, remote tracking, or automatic retry.
export function checkGitBranchPreflight(payload: unknown, approvedTargets: readonly string[], snapshot: GitBranchSnapshot): GitBranchIntent {
  const intent = parseGitBranchIntent(payload);
  if (!Array.isArray(approvedTargets) || !approvedTargets.includes(intent.branch)) {
    throw new Error('GIT_BRANCH_POLICY_DENIED');
  }
  if (!record(snapshot) || snapshot.currentBranch !== intent.expectedBranch || snapshot.head !== intent.expectedHead ||
      snapshot.clean !== true || snapshot.operationInProgress !== false || snapshot.targetCheckedOutElsewhere !== false) {
    throw new Error('GIT_BRANCH_STATE_CONFLICT');
  }
  if (intent.operation === 'git_branch_create' ? snapshot.targetHead !== null : snapshot.targetHead !== intent.expectedTargetHead) {
    throw new Error('GIT_BRANCH_TARGET_CONFLICT');
  }
  return intent;
}
