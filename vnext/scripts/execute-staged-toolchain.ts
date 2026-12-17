import * as fs from 'fs';
import * as path from 'path';
import { TaskExecutor } from '../src/local-agent/task-executor';
import { planOfflineRunners } from './plan-offline-runners';
import { acquireDurableStagedFence } from './git-mutation-fence';
import { publishStagedArtifacts, readPublishedStagedArtifact, releasePublishedStagedArtifact } from './staged-artifact-spool';
import { StagedArtifactAgentBinding, LargeArtifactAgentBinding } from '../src/local-agent/artifact-uploader';
import { assertStagedArtifactOutputsAbsent } from './staged-artifact-manifest';
import { stagedVersionArtifactName, formatStagedVersionArtifact } from './staged-version-artifact';

const { publishLargeAsync, readLargePartAsync, releaseLargeSpool } = require('./large-artifact-spool.cjs');

// Locally supplied, protected provisioning policy. This dispatcher is not
// registered as an MCP capability or reachable from an Agent task payload.
// The owner must ensure exclusive workspace use, ACLs and trusted tool
// distribution before activation. No caller-controlled roots, args or env.
export interface StagedToolchainPolicy {
  projectId:string;
  root:string;
  protectedFenceDirectory:string;
  protectedArtifactDirectory?:string;
  toolDirectories:readonly string[];
  planner:unknown;
  approvedArtifacts:Readonly<Record<string,readonly string[]>>;
}
export interface StagedToolchainIntent {
  projectId:string;
  profileId:string;
}
export function parseStagedToolchainIntent(value:unknown):StagedToolchainIntent {
  if(!value||typeof value!=='object'||Array.isArray(value)||
     (Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null))
    throw new Error('STAGED_TOOLCHAIN_INTENT_DENIED');
  const p=value as Record<string,unknown>;
  if(Object.keys(p).length!==2||!Object.prototype.hasOwnProperty.call(p,'projectId')||
     !Object.prototype.hasOwnProperty.call(p,'profileId')||typeof p.projectId!=='string'||
     !/^[a-z0-9_.-]{1,128}$/.test(p.projectId)||typeof p.profileId!=='string'||
     !/^[a-z][a-z0-9_]{1,63}$/.test(p.profileId)) throw new Error('STAGED_TOOLCHAIN_INTENT_DENIED');
  return {projectId:p.projectId,profileId:p.profileId};
}
export function selectStagedToolchainProfile(payload:unknown,policy:StagedToolchainPolicy) {
  const intent=parseStagedToolchainIntent(payload);
  if(intent.projectId!==policy.projectId||intent.profileId.startsWith('git_'))
    throw new Error('STAGED_TOOLCHAIN_POLICY_DENIED');
  const plan=planOfflineRunners(policy.planner);
  const chosen=plan.selections.find(item=>item.id===intent.profileId);
  if(!chosen) throw new Error('STAGED_TOOLCHAIN_POLICY_DENIED');
  const command=plan.commands[chosen.group]![chosen.id];
  const approved=Object.prototype.hasOwnProperty.call(policy.approvedArtifacts,chosen.id)?policy.approvedArtifacts[chosen.id]:[];
  if(!Array.isArray(approved)||approved.length>32) throw new Error('STAGED_ARTIFACT_POLICY_DENIED');
  const versionOutput=stagedVersionArtifactName(chosen.id);
  if(versionOutput&&approved.length&&(approved.length!==1||approved[0]!==versionOutput))
    throw new Error('STAGED_VERSION_ARTIFACT_POLICY_DENIED');
  return {intent,chosen,command,artifacts:[...approved]};
}
function directDirectory(dir:string):string {
  if(!path.isAbsolute(dir)||fs.lstatSync(dir).isSymbolicLink()||!fs.lstatSync(dir).isDirectory()||
    path.relative(path.resolve(dir),fs.realpathSync(dir))!=='') throw new Error('STAGED_TOOLCHAIN_ROOT_DENIED');
  return fs.realpathSync(dir);
}
export async function executeStagedToolchainProfile(payload:unknown,policy:StagedToolchainPolicy,executor:TaskExecutor,signal?:AbortSignal) {
  const selected=selectStagedToolchainProfile(payload,policy);
  if(process.platform!=='win32'||executor.isHostExecutionBlocked()) throw new Error('LOCAL_EXECUTION_RUNTIME_BLOCKED: Native staged toolchain required.');
  const root=directDirectory(policy.root), work=directDirectory(path.join(root,'work'));
  const cwd=directDirectory(path.resolve(work,selected.command.workingRelativePath||'.'));
  const rel=path.relative(work,cwd);
  if(rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)) throw new Error('STAGED_TOOLCHAIN_ROOT_DENIED');
  const toolDirectories=policy.toolDirectories.map(directDirectory);
  const fenceDirectory=directDirectory(policy.protectedFenceDirectory);
  const within=(parent:string,child:string)=>{const r=path.relative(parent,child);return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));};
  if(within(root,fenceDirectory)||within(fenceDirectory,root)) throw new Error('STAGED_TOOLCHAIN_FENCE_DENIED');
  const spool=policy.protectedArtifactDirectory?directDirectory(policy.protectedArtifactDirectory):undefined;
  if(spool&&(within(root,spool)||within(spool,root)||within(fenceDirectory,spool)||within(spool,fenceDirectory)))
    throw new Error('STAGED_TOOLCHAIN_ARTIFACT_ROOT_DENIED');
  if(selected.artifacts.length&&!spool) throw new Error('STAGED_TOOLCHAIN_ARTIFACT_ROOT_REQUIRED');
  const fence=acquireDurableStagedFence(fenceDirectory,selected.intent.projectId,'toolchain');
  let disposition:'release'|'quarantine'='release';
  try {
    if(selected.artifacts.length)assertStagedArtifactOutputsAbsent(work,selected.artifacts,selected.artifacts);
    if(signal?.aborted)throw new Error('ARTIFACT_ATTEMPT_FENCED');
    disposition='quarantine';
    const result=await executor.runStagedToolchainCandidate(selected.command.executable,selected.command.args,cwd,selected.command.timeoutMs!,
      {root,toolDirectories},signal);
    if(result.exitCode!==0||result.outputTruncated) throw new Error('STAGED_TOOLCHAIN_RESULT_UNCERTAIN');
    // Only explicitly approved diagnostic profiles may export version stdout.
    // Build/test profiles still require their own fresh child-generated outputs.
    const versionId=selected.intent.profileId;
    if(stagedVersionArtifactName(versionId)&&selected.artifacts.length) {
      const output=formatStagedVersionArtifact(versionId,result.stdout);
      const fd=fs.openSync(path.join(work,selected.artifacts[0]),'wx',0o600);
      try {fs.writeFileSync(fd,output,'utf8');fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
    }
    // Hold the shared writer fence through the post-drain artifact receipt.
    const artifactReceipt=selected.artifacts.length?publishStagedArtifacts(work,spool!,selected.intent.projectId,selected.intent.profileId,selected.artifacts,selected.artifacts):undefined;
    const artifacts=artifactReceipt?.files.map(({blob,...entry})=>entry)||[];
    disposition='release';
    return {projectId:selected.intent.projectId,profileId:selected.intent.profileId,group:selected.chosen.group,
      exitCode:result.exitCode,stdout:result.stdout,artifacts,artifactReceipt};
  } finally {await fence.finish(disposition);}
}

// Trusted local injection only; not a CLI option or an MCP-controlled root.
// The fixed local profile determines the actual output paths and protected spool.
export function createStagedArtifactAgentBinding(policy: StagedToolchainPolicy): StagedArtifactAgentBinding {
  const frozen=Object.freeze({...policy,toolDirectories:Object.freeze([...policy.toolDirectories]),
    planner:structuredClone(policy.planner),approvedArtifacts:Object.freeze(Object.fromEntries(
      Object.entries(policy.approvedArtifacts).map(([key,files])=>[key,Object.freeze([...files])])) )});
  return Object.freeze({async execute(executor,task,signal) {
    const selected=selectStagedToolchainProfile(task.payload,frozen);
    const approved=task.metadata?.artifactTransfer?.approved;
    const names=selected.artifacts.map(item=>path.posix.basename(item));
    const group=selected.chosen.group;
    const expected=group==='build'?'local:build_project':group==='test'?'local:run_tests':undefined;
    if(!expected||task.capability!==expected||task.backend!=='local'||
       task.requiredScope!==(group==='build'?'local:execute:build':'local:execute:test')||
       !frozen.protectedArtifactDirectory||!names.length||!Array.isArray(approved)||
       JSON.stringify(names)!==JSON.stringify(approved)||new Set(names.map(n=>n.toLowerCase())).size!==names.length)
      throw new Error('STAGED_ARTIFACT_AGENT_ADMISSION_DENIED');
    const projects=executor.getRegistry().listProjects();
    const project=projects.length===1?executor.getRegistry().getProject(frozen.projectId):undefined;
    if(!project||!project.enabled||!project.permissions.hostExecution||!project.permissions.read||
       project.permissions.write||path.relative(project.canonicalRoot,frozen.root)!=='')
      throw new Error('STAGED_ARTIFACT_AGENT_POLICY_DENIED');
    const registered=project.commands?.[group]?.[selected.intent.profileId];
    if(!project.permissions[group]||!registered||registered.env||
       path.relative(registered.executable,selected.command.executable)!==''||
       JSON.stringify(registered.args)!==JSON.stringify(selected.command.args)||
       (registered.workingRelativePath||'.')!==(selected.command.workingRelativePath||'.')||
       registered.timeoutMs!==selected.command.timeoutMs)
      throw new Error('STAGED_ARTIFACT_AGENT_POLICY_DENIED');
    if(signal?.aborted)throw new Error('ARTIFACT_ATTEMPT_FENCED');
    const result=await executeStagedToolchainProfile(task.payload,frozen,executor,signal);
    const receipt=result.artifactReceipt;
    if(!receipt||receipt.projectId!==selected.intent.projectId||receipt.profileId!==selected.intent.profileId||
       JSON.stringify(receipt.files.map(file=>file.path))!==JSON.stringify(selected.artifacts))
      throw new Error('ARTIFACT_SPOOL_RECEIPT_MISMATCH');
    return {batchId:receipt.batchId,onCommitted:ack=>{
      releasePublishedStagedArtifact(frozen.protectedArtifactDirectory!,receipt,{
        taskId:task.taskId,deviceId:task.targetDeviceId!,sessionId:task.lease!.claimedSessionId!,attemptId:task.activeAttemptId!,
        key:ack.key!,artifactIds:ack.artifactIds!
      });
    },files:receipt.files.map((file,index)=>({
      name:names[index],sizeBytes:file.sizeBytes,sha256:file.sha256,
      bytes:readPublishedStagedArtifact(frozen.protectedArtifactDirectory!,receipt,index)
    }))};
  }});
}

export async function executeStagedLargeToolchainProfile(
  payload: unknown,
  policy: StagedToolchainPolicy,
  executor: TaskExecutor,
  maxSizeBytes: number,
  signal?: AbortSignal
) {
  if (process.platform !== 'win32' || executor.isHostExecutionBlocked()) {
    throw new Error('LOCAL_EXECUTION_RUNTIME_BLOCKED: Native staged toolchain required.');
  }
  const selected = selectStagedToolchainProfile(payload, policy);
  if (selected.artifacts.length !== 1 || stagedVersionArtifactName(selected.intent.profileId)) {
    throw new Error('STAGED_ARTIFACT_POLICY_DENIED');
  }
  const root = directDirectory(policy.root), work = directDirectory(path.join(root, 'work'));
  const cwd = directDirectory(path.resolve(work, selected.command.workingRelativePath || '.'));
  const rel = path.relative(work, cwd);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error('STAGED_TOOLCHAIN_ROOT_DENIED');
  }
  const toolDirectories = policy.toolDirectories.map(directDirectory);
  const fenceDirectory = directDirectory(policy.protectedFenceDirectory);
  const within = (parent: string, child: string) => {
    const r = path.relative(parent, child);
    return r === '' || (!path.isAbsolute(r) && r !== '..' && !r.startsWith('..' + path.sep));
  };
  if (within(root, fenceDirectory) || within(fenceDirectory, root)) {
    throw new Error('STAGED_TOOLCHAIN_FENCE_DENIED');
  }
  const spool = policy.protectedArtifactDirectory ? directDirectory(policy.protectedArtifactDirectory) : undefined;
  if (!spool || within(root, spool) || within(spool, root) || within(fenceDirectory, spool) || within(spool, fenceDirectory)) {
    throw new Error('STAGED_TOOLCHAIN_ARTIFACT_ROOT_DENIED');
  }
  const fence = acquireDurableStagedFence(fenceDirectory, selected.intent.projectId, 'toolchain');
  let disposition: 'release' | 'quarantine' = 'release';
  try {
    assertStagedArtifactOutputsAbsent(work, selected.artifacts, selected.artifacts);
    if (signal?.aborted) throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
    disposition = 'quarantine';
    const result = await executor.runStagedToolchainCandidate(
      selected.command.executable,
      selected.command.args,
      cwd,
      selected.command.timeoutMs!,
      { root, toolDirectories },
      signal
    );
    if (result.exitCode !== 0 || result.outputTruncated) {
      throw new Error('STAGED_TOOLCHAIN_RESULT_UNCERTAIN');
    }
    const artifactReceipt = await publishLargeAsync(
      work,
      spool,
      selected.artifacts[0],
      selected.artifacts[0],
      () => !signal?.aborted
    );
    if (!Number.isSafeInteger(artifactReceipt?.sizeBytes) || artifactReceipt.sizeBytes > maxSizeBytes) {
      throw new Error('LARGE_R2_LOGICAL_LIMIT');
    }
    disposition = 'release';
    return {
      projectId: selected.intent.projectId,
      profileId: selected.intent.profileId,
      group: selected.chosen.group,
      exitCode: result.exitCode,
      stdout: result.stdout,
      artifactReceipt
    };
  } finally {
    await fence.finish(disposition);
  }
}

export function createStagedLargeArtifactAgentBinding(policy: StagedToolchainPolicy): LargeArtifactAgentBinding {
  const frozen = Object.freeze({
    ...policy,
    toolDirectories: Object.freeze([...policy.toolDirectories]),
    planner: structuredClone(policy.planner),
    approvedArtifacts: Object.freeze(Object.fromEntries(
      Object.entries(policy.approvedArtifacts).map(([key, files]) => [key, Object.freeze([...files])])
    ))
  });
  return Object.freeze({
    async execute(executor, task, signal) {
      // Reject unsupported/blocked runtime before interpreting a Windows-only plan.
      if (process.platform !== 'win32' || executor.isHostExecutionBlocked()) {
        throw new Error('LOCAL_EXECUTION_RUNTIME_BLOCKED: Native staged toolchain required.');
      }
      const selected = selectStagedToolchainProfile(task.payload, frozen);
      const transfer = task.metadata?.artifactTransfer;
      const approved = transfer?.approved;
      const names = selected.artifacts.map(item => path.posix.basename(item));
      const group = selected.chosen.group;
      const expected = group === 'build' ? 'local:build_project' : group === 'test' ? 'local:run_tests' : undefined;
      if (!expected || task.capability !== expected || task.backend !== 'local' ||
          task.requiredScope !== (group === 'build' ? 'local:execute:build' : 'local:execute:test') ||
          transfer?.mode !== 'large-v1' || !Number.isSafeInteger(transfer?.maxSizeBytes) ||
          !frozen.protectedArtifactDirectory || names.length !== 1 || !Array.isArray(approved) ||
          JSON.stringify(names) !== JSON.stringify(approved) ||
          !task.metadata?.executionAdmission?.policyRevision) {
        throw new Error('STAGED_ARTIFACT_AGENT_ADMISSION_DENIED');
      }
      const projects = executor.getRegistry().listProjects();
      const project = projects.length === 1 ? executor.getRegistry().getProject(frozen.projectId) : undefined;
      if (!project || !project.enabled || !project.permissions.hostExecution || !project.permissions.read ||
          project.permissions.write || path.relative(project.canonicalRoot, frozen.root) !== '') {
        throw new Error('STAGED_ARTIFACT_AGENT_POLICY_DENIED');
      }
      const registered = project.commands?.[group]?.[selected.intent.profileId];
      if (!project.permissions[group] || !registered || registered.env ||
          path.relative(registered.executable, selected.command.executable) !== '' ||
          JSON.stringify(registered.args) !== JSON.stringify(selected.command.args) ||
          (registered.workingRelativePath || '.') !== (selected.command.workingRelativePath || '.') ||
          registered.timeoutMs !== selected.command.timeoutMs) {
        throw new Error('STAGED_ARTIFACT_AGENT_POLICY_DENIED');
      }
      if (signal?.aborted) throw new Error('LARGE_ARTIFACT_ATTEMPT_FENCED');
      const result = await executeStagedLargeToolchainProfile(task.payload, frozen, executor, transfer.maxSizeBytes, signal);
      const receipt = result.artifactReceipt;
      if (!receipt || receipt.path !== selected.artifacts[0]) {
        throw new Error('ARTIFACT_SPOOL_RECEIPT_MISMATCH');
      }
      const policyRevision = task.metadata.executionAdmission.policyRevision;
      return {
        batchId: receipt.batchId,
        name: names[0],
        sizeBytes: receipt.sizeBytes,
        sha256: receipt.sha256,
        partsSha: receipt.partsSha,
        readPart: index => readLargePartAsync(frozen.protectedArtifactDirectory!, receipt, index, () => !signal?.aborted),
        onCommitted: ack => {
          releaseLargeSpool(frozen.protectedArtifactDirectory!, receipt, {
            taskId: task.taskId,
            deviceId: task.targetDeviceId!,
            sessionId: task.lease!.claimedSessionId!,
            attemptId: task.activeAttemptId!,
            policyRevision,
            key: ack.key!,
            artifactIds: ack.artifactIds!
          });
        }
      };
    }
  });
}
