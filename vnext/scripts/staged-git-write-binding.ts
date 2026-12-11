import { StagedGitWriteBinding, TaskExecutor } from '../src/local-agent/task-executor';
import { StagedGitPolicy, createNativeStagedGitAdapter } from './native-staged-git-adapter';
import { parseGitBranchIntent } from './plan-git-branch-mutations';
import { runGitBranchMutation } from './execute-git-branch-mutations';
import { parseGitIndexIntent, runGitIndexMutation } from './execute-git-index-mutations';

// Trusted provisioning assembles the existing concrete native implementation.
// The public Agent does not inject this binding yet. The dedicated executor
// requires one registered project and rejects every other capability.
export function createStagedGitWriteBinding(input:StagedGitPolicy):StagedGitWriteBinding {
  const policy=Object.freeze({...input,
    approvedTargets:Object.freeze([...input.approvedTargets]),
    approvedPaths:Object.freeze([...input.approvedPaths])});
  return Object.freeze({
    projectId:policy.projectId,root:policy.root,
    async execute(executor:TaskExecutor,payload:unknown,signal?:AbortSignal) {
      if(!payload||typeof payload!=='object'||Array.isArray(payload)) throw new Error('LOCAL_GIT_WRITE_INTENT_DENIED');
      const operation=(payload as Record<string,unknown>).operation;
      if(operation==='git_branch_create'||operation==='git_switch') {
        const intent=parseGitBranchIntent(payload);
        if(intent.projectId!==policy.projectId) throw new Error('LOCAL_GIT_WRITE_POLICY_DENIED');
        return runGitBranchMutation(intent,createNativeStagedGitAdapter(executor,policy,signal));
      }
      if(operation==='git_stage'||operation==='git_commit') {
        const intent=parseGitIndexIntent(payload);
        if(intent.projectId!==policy.projectId) throw new Error('LOCAL_GIT_WRITE_POLICY_DENIED');
        return runGitIndexMutation(intent,createNativeStagedGitAdapter(executor,policy,signal));
      }
      throw new Error('LOCAL_GIT_WRITE_INTENT_DENIED');
    }
  });
}
