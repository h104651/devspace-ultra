// Deliberately local-only diagnostic candidate. The standard Flutter batch
// launcher rewrites engine.stamp via a temporary file even after warm-up.
// Run only a pre-provisioned protected snapshot and never grant SDK write access
// to make an unexpected update succeed. No caller-supplied arguments or paths.
import * as path from 'node:path';
import * as fs from 'node:fs';
import { preparedFlutterProjectArgs } from './flutter-project-profile';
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
  // Flutter 3.44.9 findProjectRoot climbs ancestors until pubspec.yaml.
  // Use the already prepared fixed project, not its non-project parent;
  // the latter walks outside the fixture and encounters the denied host Temp.
  const root=directFlutterDirectory(policy.root),work=directFlutterDirectory(path.join(root,'work','flutter-fixture'));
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

// Trusted local candidate only. The fixed directory is a disposable fixture,
// not a remotely selected user's repo. Reuse the same writer fence as version
// diagnostics, and keep SDK seal checks on both sides of the native invocation.
export async function executePreparedFlutterProjectProfile(profile:unknown,policy:PreparedFlutterDiagnosticPolicy&{
  allowDependencyMutation:boolean
},executor:TaskExecutor,signal?:AbortSignal) {
  const args=preparedFlutterProjectArgs(profile,policy.allowDependencyMutation);
  if(process.platform!=='win32'||executor.isHostExecutionBlocked())throw new Error('LOCAL_EXECUTION_RUNTIME_BLOCKED');
  if(!policy.seal||typeof policy.seal!=='object')throw new Error('FLUTTER_PREPARED_SEAL_REQUIRED');
  const root=directFlutterDirectory(policy.root);
  const work=directFlutterDirectory(path.join(root,'work','flutter-fixture'));
  const fenceDir=directFlutterDirectory(policy.protectedFenceDirectory);
  const inside=(a:string,b:string)=>{const r=path.relative(a,b);return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));};
  if(inside(root,fenceDir)||inside(fenceDir,root))throw new Error('FLUTTER_PREPARED_FENCE_DENIED');
  const fence=acquireDurableStagedFence(fenceDir,'flutter-diagnostic','toolchain');
  let disposition:'release'|'quarantine'='release';
  try {
    const plan=inspectPreparedFlutterSnapshot(root,process.arch,policy.seal);
    const lock=path.join(work,'pubspec.lock'),config=path.join(work,'.dart_tool','package_config.json');
    const pub=profile==='flutter_pub_get_offline';
    if(pub&&(fs.existsSync(lock)||fs.existsSync(config)))throw new Error('FLUTTER_FIXTURE_OUTPUT_NOT_FRESH');
    if(!pub&&(!fs.existsSync(lock)||!fs.existsSync(config)))throw new Error('FLUTTER_FIXTURE_DEPENDENCIES_MISSING');
    if(signal?.aborted)throw new Error('ARTIFACT_ATTEMPT_FENCED');
    disposition='quarantine';
    const result=await executor.runStagedToolchainCandidate(plan.executable,[...plan.args.slice(0,4),...args],work,180000,
      {root,toolDirectories:[...policy.toolDirectories]},signal);
    if(result.exitCode!==0||result.outputTruncated||signal?.aborted)throw new Error('FLUTTER_PREPARED_RESULT_UNCERTAIN');
    inspectPreparedFlutterSnapshot(root,process.arch,policy.seal);
    // A local fixture verifies the fresh output and source/lock integrity
    // independently. Never publish arbitrary stdout to the gateway.
    disposition='release';
    return {exitCode:0,stdout:result.stdout};
  } finally {await fence.finish(disposition);}
}
