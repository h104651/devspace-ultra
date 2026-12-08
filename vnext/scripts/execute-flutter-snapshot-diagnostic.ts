// Deliberately local-only diagnostic candidate. The standard Flutter batch
// launcher rewrites engine.stamp via a temporary file even after warm-up.
// Run only a pre-provisioned protected snapshot and never grant SDK write access
// to make an unexpected update succeed. No caller-supplied arguments or paths.
import * as path from 'node:path';
import { TaskExecutor } from '../src/local-agent/task-executor';
import { acquireDurableStagedFence } from './git-mutation-fence';
import { directFlutterDirectory,inspectPreparedFlutterSnapshot,normalizeFlutterVersion,FlutterSnapshotSeal } from './flutter-snapshot-contract';
export interface PreparedFlutterDiagnosticPolicy {
  root:string;
  protectedFenceDirectory:string;
  toolDirectories:readonly string[];
  // Captured by the trusted provisioning owner before any package execution.
  seal:FlutterSnapshotSeal;
}
export async function executePreparedFlutterDiagnostic(policy:PreparedFlutterDiagnosticPolicy,executor:TaskExecutor,signal?:AbortSignal) {
  if(process.platform!=='win32'||executor.isHostExecutionBlocked())throw new Error('LOCAL_EXECUTION_RUNTIME_BLOCKED');
  if(!policy.seal||typeof policy.seal!=='object')throw new Error('FLUTTER_PREPARED_SEAL_REQUIRED');
  const root=directFlutterDirectory(policy.root),work=directFlutterDirectory(path.join(root,'work'));
  const fenceDir=directFlutterDirectory(policy.protectedFenceDirectory);
  const inside=(a:string,b:string)=>{const r=path.relative(a,b);return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));};
  if(inside(root,fenceDir)||inside(fenceDir,root))throw new Error('FLUTTER_PREPARED_FENCE_DENIED');
  // Use the same protected writer fence directory as the staged workspace.
  const fence=acquireDurableStagedFence(fenceDir,'flutter-diagnostic','toolchain');
  let disposition:'release'|'quarantine'='release';
  try {
    const plan=inspectPreparedFlutterSnapshot(root,process.arch,policy.seal);
    if(signal?.aborted)throw new Error('ARTIFACT_ATTEMPT_FENCED');
    disposition='quarantine';
    const result=await executor.runStagedToolchainCandidate(plan.executable,plan.args,work,120000,
      {root,toolDirectories:[...policy.toolDirectories]},signal);
    if(result.exitCode!==0||result.outputTruncated||signal?.aborted)throw new Error('FLUTTER_PREPARED_RESULT_UNCERTAIN');
    inspectPreparedFlutterSnapshot(root,process.arch,policy.seal);
    const diagnostic=normalizeFlutterVersion(result.stdout,plan.sdk);
    disposition='release';
    return {diagnostic,exitCode:0};
  } finally {await fence.finish(disposition);}
}
