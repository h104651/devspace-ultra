import { StagedGitNetworkBinding, TaskExecutor } from '../src/local-agent/task-executor';
import { StagedGitPolicy } from './native-staged-git-adapter';
import { createNativeHttpsGitNetworkBroker } from './native-staged-git-network';
import { ProtectedGitCredentialProvider, IsolatedTestTlsTarget } from './git-https-transport';
import { GitNetworkPolicy, parseGitNetworkIntent, validateGitNetworkEndpoint } from './plan-git-network';
import { executeGitNetworkIntent } from './execute-git-network';

// Trusted local provisioning only. No task-supplied URL, credential,
// executable, path, transport factory or generic write authority.
export function createStagedGitNetworkBinding(staged:StagedGitPolicy,input:GitNetworkPolicy,
    credentials:ProtectedGitCredentialProvider,tlsTarget?:IsolatedTestTlsTarget):StagedGitNetworkBinding {
  const policy=Object.freeze({...staged,approvedTargets:Object.freeze([...staged.approvedTargets]),
    approvedPaths:Object.freeze([...staged.approvedPaths])});
  const remotePolicy=Object.freeze({projectId:input.projectId,remotes:Object.freeze(input.remotes.map(remote=>
    Object.freeze({id:remote.id,url:validateGitNetworkEndpoint(remote.url),approvedBranches:Object.freeze([...remote.approvedBranches]),
      operations:Object.freeze([...remote.operations])})))});
  if(policy.projectId!==remotePolicy.projectId||!credentials||typeof credentials.getCredential!=='function'||
     !remotePolicy.remotes.length||new Set(remotePolicy.remotes.map(r=>r.id)).size!==remotePolicy.remotes.length||
     remotePolicy.remotes.some(r=>r.approvedBranches.some(branch=>!policy.approvedTargets.includes(branch))))
    throw new Error('LOCAL_GIT_NETWORK_POLICY_DENIED');
  const fixedCredentials=Object.freeze({getCredential:credentials.getCredential.bind(credentials)});
  return Object.freeze({projectId:policy.projectId,root:policy.root,
    async execute(executor:TaskExecutor,payload:unknown,signal?:AbortSignal) {
      const intent=parseGitNetworkIntent(payload);
      if(intent.projectId!==policy.projectId)throw new Error('LOCAL_GIT_NETWORK_POLICY_DENIED');
      if(signal?.aborted)throw new Error('GIT_NETWORK_CANCELLED');
      return executeGitNetworkIntent(intent,createNativeHttpsGitNetworkBroker(intent,remotePolicy,policy,fixedCredentials,executor,signal,tlsTarget),signal);
    }
  });
}
