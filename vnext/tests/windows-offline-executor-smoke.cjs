// Trusted hosted CI orchestration; no task-supplied launch configuration.
const assert = require('node:assert/strict');
const path = require('node:path');
const { TaskExecutor } = require('../dist/local-agent/task-executor');
const { PACKAGE_NAME_RE, assertAuthorizedAcceptanceEnv } = require('./acceptance-environment.cjs');
const {
  classifyGradleOutcome,
  classifyDartPubOutcome,
  classifyDartAnalyzeOutcome,
  classifyFlutterDiagnosticOutcome,
} = require('./windows-blocked-classification.cjs');
async function main() {
  const acceptanceMode = assertAuthorizedAcceptanceEnv();
  let appContainerDosPathAvailable = true;
  const acSecurityProbes = {
    dosCanonicalizationError: 'unknown',
    driveRootListDenied: false,
    jdkWriteDenied: false,
    gradleSdkWriteDenied: false,
    localPipeAllowed: false,
    globalPipeDenied: false,
    globalPipeError: 'unknown',
    dartSdkWriteDenied: false,
    flutterSdkWriteDenied: false,
  };
  const reportItems = [];
  const recordItem = (id, status, detail = {}) => {
    reportItems.push({ id, scope: 'appcontainer', arch: process.arch, status, ...detail });
  };
  const [host,root,sid,port,hostGit,packageName] = process.argv.slice(2);
  assert.match(packageName, PACKAGE_NAME_RE);
  if (acceptanceMode === 'local-arm64') assert.ok(packageName.startsWith('DevSpace.Local.'));
  else assert.ok(packageName.startsWith('DevSpace.CI.'));
  const work=path.join(root,'work');
  const projects=[{projectId:'fixture',root:work,permissions:{read:true,test:true,hostExecution:true},commands:{test:{offline:{
    executable:path.join(root,'tool','node.exe'),
    args:['--preserve-symlinks-main',path.join(root,'tool','Probe.cjs'),root,port],timeoutMs:30000
  }}}}];
  const executor=new TaskExecutor({projects,windowsJobRunnerPath:host,windowsAppContainerSid:sid});
  const task={capability:'local:run_tests',payload:{projectId:'fixture',runnerId:'offline'}};
  const result=await executor.executeTask(task,()=>{});
  assert.equal(result.exitCode,0);
  assert.match(result.stdout,/NATIVE_RUNNER_OFFLINE_TOKEN_VERIFIED/);
  const isolated=await executor.executeProcessWithoutShell(path.join(root,'tool','node.exe'),
    ['-e',"process.stdout.write('fixture\\0');process.stderr.write('diagnostic')"],work,undefined,()=>{},10000,undefined,true);
  assert.equal(isolated.stdout,'fixture\0');
  assert.equal(isolated.outputTruncated,false);
  // Verify DOTNET_ROOT propagates to WindowsJobRunner (when set) without leaking into AppContainer children.
  const prevDotnetRoot = process.env.DOTNET_ROOT;
  if (!prevDotnetRoot) {
    // Only synthesize when dotnet.exe is globally available without DOTNET_ROOT.
    const { spawnSync } = require('node:child_process');
    if (spawnSync('dotnet', ['--version'], { stdio: 'ignore' }).status === 0) {
      process.env.DOTNET_ROOT = path.join(root, 'synthetic-dotnet-root');
    }
  }
  try {
    const dotnetProbe = await executor.executeProcessWithoutShell(path.join(root,'tool','node.exe'),
      ['-e',"process.stdout.write(JSON.stringify({hasDotnetRoot:Object.prototype.hasOwnProperty.call(process.env,'DOTNET_ROOT'),dotnetRoot:process.env.DOTNET_ROOT??null}))"],
      work,undefined,()=>{},10000,undefined,true);
    const parsedDotnet = JSON.parse(dotnetProbe.stdout);
    assert.deepEqual(parsedDotnet, { hasDotnetRoot: false, dotnetRoot: null });
    console.log('DOTNET_ROOT_APPCONTAINER_NON_LEAKAGE PASS', process.arch, JSON.stringify({ hostDotnetRootConfigured: Boolean(process.env.DOTNET_ROOT) }));
    recordItem('ac_dotnet_root_non_leakage', 'PASS', { hostDotnetRootConfigured: Boolean(process.env.DOTNET_ROOT) });
  } finally {
    if (prevDotnetRoot === undefined) delete process.env.DOTNET_ROOT;
    else process.env.DOTNET_ROOT = prevDotnetRoot;
  }
  const bounded=await executor.executeProcessWithoutShell(path.join(root,'tool','node.exe'),
    ['-e',"process.stderr.write('x'.repeat(270000));process.stdout.write('fixture')"],work,undefined,()=>{},10000,undefined,true);
  assert.equal(bounded.outputTruncated,true);
  const noHost=new TaskExecutor({projects,windowsAppContainerSid:sid});
  await assert.rejects(()=>noHost.executeTask(task,()=>{}),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
  const invalid=new TaskExecutor({projects,windowsJobRunnerPath:host,windowsAppContainerSid:'invalid'});
  await assert.rejects(()=>invalid.executeTask(task,()=>{}),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
  const held=new TaskExecutor({projects,windowsJobRunnerPath:host,windowsAppContainerSid:sid,hostExecutionBlocked:true});
  await assert.rejects(()=>held.executeTask(task,()=>{}),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
  const raw=new TaskExecutor({projects,windowsJobRunnerPath:host,windowsAppContainerSid:sid,allowRawShell:true});
  await assert.rejects(()=>raw.executeTask({capability:'local:raw_shell',payload:{projectId:'fixture',command:'echo fixture'}},()=>{}),/RAW_SHELL_DENIED/);
  const extraProjects=JSON.parse(JSON.stringify(projects));
  extraProjects[0].commands.test.offline.env={HOME:work};
  const extra=new TaskExecutor({projects:extraProjects,windowsJobRunnerPath:host,windowsAppContainerSid:sid});
  await assert.rejects(()=>extra.executeTask(task,()=>{}),/LOCAL_RUNNER_ENV_DENIED/);
  // Reserved Git IDs cannot smuggle non-Git verbs or omit the bounded timeout.
  // A synthetic file tests rejection before any Git process can start.
  const fs=require('node:fs');
  const stagedGit=path.join(root,'work','git.exe');
  fs.writeFileSync(stagedGit,'fixture-not-executable');
  const gitProfiles={git_log:{executable:stagedGit,args:['push','origin','main'],timeoutMs:30000}};
  const gitProject={projectId:'git-fixture',root:work,permissions:{read:true,test:true,hostExecution:true},commands:{test:gitProfiles}};
  const gitTask={capability:'local:run_tests',payload:{projectId:'git-fixture',runnerId:'git_log'}};
  const gitExecutor=new TaskExecutor({projects:[gitProject],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
  await assert.rejects(()=>gitExecutor.executeTask(gitTask,()=>{}),/LOCAL_GIT_PROFILE_DENIED/);
  delete gitProfiles.git_log.timeoutMs;
  const missingTimeout=new TaskExecutor({projects:[gitProject],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
  await assert.rejects(()=>missingTimeout.executeTask(gitTask,()=>{}),/LOCAL_GIT_PROFILE_DENIED/);
  gitProject.permissions.read=false;
  const noRead=new TaskExecutor({projects:[gitProject],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
  await assert.rejects(()=>noRead.executeTask(gitTask,()=>{}),/LOCAL_PROJECT_PERMISSION_DENIED/);
  fs.unlinkSync(stagedGit);
  recordItem('ac_core_boundary', 'PASS');
  const canon=p=>fs.realpathSync(p);
  const crypto=require('node:crypto');
  const failures=[];
  async function verify(label,fn) {
    const startIdx = reportItems.length;
    try {
      await fn();
      const subItems = reportItems.slice(startIdx);
      const hasBlocked = subItems.some(i => i.status === 'BLOCKED');
      console.log(label + (hasBlocked ? ' PARTIAL_WITH_BLOCKED' : ' PASS'));
    }
    catch(error) {
      console.error(label+' FAIL',error);
      // Do not start another child if the process tree is not proven drained.
      if(error?.code==='LOCAL_PROCESS_TREE_UNCERTAIN'||String(error?.message).includes('LOCAL_PROCESS_TREE_UNCERTAIN')) throw error;
      failures.push(label);
    }
  }
  await verify('NATIVE_GIT_FIXTURE',async()=>{
  // Real Git-for-Windows through the same zero-capability native runner.
  // Host Git is used only to provision and independently inspect the synthetic repo.
  require('ts-node/register');
  const {createStagedGitWriteBinding}=require('../scripts/staged-git-write-binding');
  const {buildGitReadArgs}=require('../dist/local-agent/git-read-plan');
  const {execFileSync}=require('node:child_process');
  const repo=path.join(work,'git-repo');
  fs.mkdirSync(repo);
  const prefix=path.basename(path.dirname(path.dirname(hostGit))).toLowerCase();
  assert.ok(['mingw64','clangarm64','ucrt64','clang64'].includes(prefix),'Unexpected hosted Git prefix');
  const executable=canon(path.join(root,'tool','git-dist',prefix,'bin','git.exe'));
  const image=fs.readFileSync(executable);
  assert.equal(image.readUInt16LE(0),0x5a4d);
  const pe=image.readUInt32LE(0x3c);
  assert.equal(image.readUInt32LE(pe),0x4550);
  const machine=image.readUInt16LE(pe+4);
  const expectedMachine=process.arch==='arm64'?0xaa64:0x8664;
  assert.equal(machine,expectedMachine,'Hosted Git distribution must match native runner architecture');
  console.log('STAGED_GIT_NATIVE_ARCH PASS',process.arch);
  const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'};
  for(const key of Object.keys(env)) if(key.startsWith('GIT_')&&!['GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL','GIT_OPTIONAL_LOCKS','GIT_NO_LAZY_FETCH','GIT_TERMINAL_PROMPT'].includes(key)) delete env[key];
  const git=args=>execFileSync(hostGit,args,{cwd:repo,env,encoding:'utf8',timeout:10000,maxBuffer:262144});
  git(['init','-q','-b','main','--object-format=sha1','--template=']);
  git(['config','user.name','Synthetic Fixture']);
  git(['config','user.email','fixture@example.invalid']);
  git(['config','commit.gpgsign','false']);
  fs.writeFileSync(path.join(repo,'fixture.txt'),'before\n');
  git(['add','fixture.txt']);git(['commit','-qm','initial']);
  const head=git(['rev-parse','HEAD']).trim();
  const policy={projectId:'native-git-fixture',root:canon(repo),executable,
    emptyHooksDirectory:canon(path.join(root,'tool','empty-hooks')),
    protectedFenceDirectory:canon(path.join(root,'protected')),
    approvedTargets:['feat/native-fixture'],approvedPaths:['fixture.txt'],timeoutMs:10000};
  const actual=new TaskExecutor({projects:[{projectId:policy.projectId,root:repo,permissions:{read:true,test:true,hostExecution:true},commands:{test:{git_log:{
    executable,args:buildGitReadArgs('git_log',{head,limit:1}),timeoutMs:10000
  }}}}],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
  // Fixture-only observation of the exact compiled runner. Keep diagnostics
  // separate from machine-readable stdout and print only on synthetic failure.
  // Never add arbitrary remote task output or credentials to this diagnostic.
  const originalRun=actual.executeProcessWithoutShell.bind(actual);
  let sequence=0;
  actual.executeProcessWithoutShell=async (exe,args,cwd,extra,onLog,timeout,signal,stdoutOnly)=>{
    assert.equal(exe,executable);
    const number=++sequence;
    const verb=args[0]==='--version'?'version':
      args.find(a=>['log','config','symbolic-ref','rev-parse','for-each-ref','ls-tree','status','update-ref','switch','diff','add','ls-files','write-tree','commit-tree','show'].includes(a))||'other';
    const diagnostics=[];
    let size=0;
    console.log('STAGED_GIT_STEP BEGIN',number,verb);
    try {
      const result=await originalRun(exe,args,cwd,extra,line=>{
        if(line.startsWith('[STDERR]')&&size<4096) {
          const accepted=line.slice(0,4096-size); diagnostics.push(accepted);size+=accepted.length;
        }
        onLog(line);
      },timeout,signal,stdoutOnly);
      console.log('STAGED_GIT_STEP PASS',number,verb);
      return result;
    } catch(error) {
      console.error('STAGED_GIT_STEP FAIL',number,verb,diagnostics.join('\n'));
      throw error;
    }
  };
  // Verify relocation separately from the zero-capability execution.
  // Use the same allowlisted minimal environment and exact staged image;
  // this host-side probe is only the fixed --version command on hosted CI.
  const minimal={SystemRoot:process.env.SystemRoot||process.env.SYSTEMROOT,WINDIR:process.env.WINDIR,
    PATH:path.dirname(executable)+';'+path.join(process.env.SystemRoot||process.env.SYSTEMROOT,'System32'),
    HOME:repo,USERPROFILE:repo,APPDATA:repo,LOCALAPPDATA:repo,TEMP:repo,TMP:repo,TMPDIR:repo,
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'};
  const relocatedVersion=execFileSync(executable,['--version'],{cwd:repo,env:minimal,encoding:'utf8',timeout:10000,maxBuffer:262144});
  assert.match(relocatedVersion,/^git version /);
  console.log('STAGED_GIT_HOST_RELOCATION PASS',process.arch);
  // Read-only path diagnostics: compare native DOS canonicalization against
  // the ordinary Node path resolver inside the exact same package and cwd.
  // No filesystem ACL grants, namespace changes or alternate host fallback.
  const pathProbe=await originalRun(path.join(root,'tool','node.exe'),
    ['-e',"const fs=require('fs');const result={cwdReadable:false,jsRealpath:'unknown',nativeRealpath:'unknown'};try{result.cwdReadable=fs.statSync('.').isDirectory()}catch(e){result.cwdError=e.code};for(const [key,fn] of [['jsRealpath',fs.realpathSync],['nativeRealpath',fs.realpathSync.native]]){try{fn('.');result[key]='ok'}catch(e){result[key]=e.code||'unknown'}};console.log(JSON.stringify(result))"],
    policy.root,undefined,()=>{},10000,undefined,true);
  console.log('APPCONTAINER_PATH_API_PROBE',process.arch,pathProbe.stdout.trim());
  const pathReport=JSON.parse(pathProbe.stdout);
  assert.equal(pathReport.cwdReadable,true);
  acSecurityProbes.dosCanonicalizationError=pathReport.nativeRealpath;
  if(acceptanceMode==='github-hosted') {
    assert.equal(pathReport.nativeRealpath,'ok','Native DOS path resolution remains unavailable');
  } else {
    assert.ok(['ok','EPERM','EACCES'].includes(pathReport.nativeRealpath),'Unexpected path probe result: '+pathReport.nativeRealpath);
    if(pathReport.nativeRealpath!=='ok') {
      appContainerDosPathAvailable=false;
      console.log('APPCONTAINER_DOS_CANONICALIZATION BLOCKED_WITHOUT_GLOBAL_LEASE (not PASS)',process.arch,pathReport.nativeRealpath);
    }
  }
  // The namespace boundary must never grant drive-root listing.
  const rootDenial=await originalRun(path.join(root,'tool','node.exe'),
    ['-e',"const fs=require('fs'),path=require('path');try{fs.readdirSync(path.parse(process.cwd()).root);process.exitCode=9}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e;console.log('DRIVE_ROOT_LIST_DENIED',e.code)}"],
    policy.root,undefined,()=>{},10000,undefined,true);
  assert.match(rootDenial.stdout,/DRIVE_ROOT_LIST_DENIED/);
  acSecurityProbes.driveRootListDenied=true;
  const version=await actual.runStagedGitCandidate(executable,['--version'],policy.root,10000);
  assert.match(version,/^git version /);
  recordItem('ac_git_version', 'PASS', { version: version.trim() });
  if(!appContainerDosPathAvailable) {
    // Strict local AppContainer without FixtureDosPathLease blocks cwd canonicalization in MinGW Git.
    await assert.rejects(()=>actual.executeTask({capability:'local:git_read',payload:{projectId:policy.projectId,operation:'git_log',head,limit:1}},()=>{}));
    console.log('PHASE4_APPCONTAINER_GIT_WORKTREE BLOCKED_DOS_CANONICALIZATION (not PASS)',process.arch);
    recordItem('ac_git_worktree', 'BLOCKED', { reason: 'P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED' });
    return;
  }
  const read=await actual.executeTask({capability:'local:git_read',payload:{projectId:policy.projectId,operation:'git_log',head,limit:1}},()=>{});
  assert.ok(read.stdout.includes(head));
  assert.ok(!read.stdout.includes('NATIVE_RUNNER_OFFLINE_TOKEN_VERIFIED'));
  // Real local task dispatch via a separate trusted binding, not a direct
  // call to the branch/index candidate. Generic writers remain disabled.
  const writer=new TaskExecutor({projects:[{projectId:policy.projectId,root:policy.root,
    permissions:{read:true,hostExecution:true,write:false,test:false,build:false}}],
    windowsJobRunnerPath:host,windowsAppContainerSid:sid,stagedGitWriteBinding:createStagedGitWriteBinding(policy)});
  await assert.rejects(()=>writer.executeTask({capability:'local:run_tests',payload:{projectId:policy.projectId}},()=>{}),/LOCAL_STAGED_GIT_EXCLUSIVE/);
  const writeTask=payload=>writer.executeTask({backend:'local',capability:'local:git_write',requiredScope:'local:git:write',payload},()=>{});
  await assert.rejects(()=>writer.executeTask({backend:'local',capability:'local:git_write',requiredScope:'local:git:read',payload:{projectId:policy.projectId}},()=>{}),/ADMISSION_DENIED/);
  // Keep the exact same bounded synthetic diagnostics for the writer.
  const writerRun=writer.executeProcessWithoutShell.bind(writer);
  writer.executeProcessWithoutShell=async(exe,args,cwd,extra,onLog,timeout,signal,stdoutOnly)=>{
    const diagnostics=[];let size=0;
    try {return await writerRun(exe,args,cwd,extra,line=>{
      if(line.startsWith('[STDERR]')&&size<4096) {const part=line.slice(0,4096-size);diagnostics.push(part);size+=part.length;}
      onLog(line);
    },timeout,signal,stdoutOnly);}
    catch(error){console.error('STAGED_GIT_WRITE_TASK FAIL',diagnostics.join('\n'));throw error;}
  };
  const create={projectId:policy.projectId,operation:'git_branch_create',expectedBranch:'main',expectedHead:head,branch:'feat/native-fixture'};
  // The production-style admission and actual native writer now share the
  // same disposable MCP -> Gateway -> Agent -> AppContainer route.
  const {GatewayServer}=require('../dist/gateway/server');
  const {LocalAgentClient}=require('../dist/local-agent/client');
  const writerGatewayRoot=path.join(root,'protected','git-writer-gateway');
  fs.mkdirSync(writerGatewayRoot);
  const writerDeviceId='native-git-writer',writerActor='native-git-client';
  const writerGateway=new GatewayServer({port:0,host:'127.0.0.1',storageDir:writerGatewayRoot,
    masterSecret:'native-git-write-fixture-secret',kaggleMockMode:true,
    stagedGitWriteRules:[{actorId:writerActor,targetDeviceId:writerDeviceId,projectId:policy.projectId,
      branches:policy.approvedTargets,paths:policy.approvedPaths,operations:['git_branch_create','git_switch','git_stage','git_commit']}]});
  let writerAgent,commit;
  try {
    await writerGateway.start();
    // Trusted synthetic token only; public device registration still does not
    // grant this reserved scope. No production authorization is changed.
    const deviceToken=writerGateway.authManager.generateToken(writerDeviceId,'device',['device:connect','local:git:write']).token;
    const clientToken=writerGateway.authManager.generateToken(writerActor,'client',['mcp:access','tasks:submit','tasks:read','local:git:write']).token;
    const adminToken=writerGateway.authManager.generateToken(writerActor,'client',['admin']).token;
    writerAgent=new LocalAgentClient({gatewayUrl:'ws://127.0.0.1:'+writerGateway.httpServer.address().port+'/ws/agent',
      deviceId:writerDeviceId,token:deviceToken,projects:[{projectId:policy.projectId,root:policy.root,
        permissions:{read:true,hostExecution:true,write:false,test:false,build:false}}],
      windowsJobRunnerPath:host,windowsAppContainerSid:sid,stagedGitWriteBinding:createStagedGitWriteBinding(policy),
      heartbeatIntervalMs:1000,pollIntervalMs:200});
    writerAgent.start();
    const deadline=Date.now()+10000;
    let registered;
    while(Date.now()<deadline) {
      registered=writerGateway.connectionManager.getAgent(writerDeviceId);
      if(registered?.executionPolicyRevision&&registered.capabilities.includes('local:git_write'))break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.deepEqual(registered?.capabilities,['local:git_write']);
    const call=async(name,args,bearer=clientToken)=>{
      const response=await fetch('http://127.0.0.1:'+writerGateway.httpServer.address().port+'/mcp',{
        method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+bearer},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
      return await response.json();
    };
    const request={targetDeviceId:writerDeviceId,clientRequestId:'create-fixture',intent:create};
    assert.match(JSON.stringify(await call('local_git_write',request,adminToken)),/AUTH_FORBIDDEN/);
    assert.match(JSON.stringify(await call('local_git_write',{...request,intent:{...create,branch:'feat/denied'}})),/STAGED_GIT_WRITE_POLICY_DENIED/);
    assert.match(JSON.stringify(await call('remote_task_submit',{backend:'local',capability:'local:git_write',payload:create,targetDeviceId:writerDeviceId})),/LOCAL_GIT_ACTIVATION_HELD/);
    let requestNo=0;
    const remoteWrite=async intent=>{
      const args={targetDeviceId:writerDeviceId,clientRequestId:'mutation-'+(++requestNo),intent};
      const submission=await call('local_git_write',args);
      const parsed=JSON.parse(submission.result.content[0].text);
      assert.equal(parsed.isReplay,false,JSON.stringify(submission));
      const completed=await writerGateway.taskStore.waitForTask(parsed.taskId,{timeoutMs:30000});
      assert.equal(completed.timedOut,false);
      assert.equal(completed.task.status,'succeeded',JSON.stringify(completed.task.error));
      assert.equal(completed.task.metadata.stagedAdmission.receipt.attemptId,completed.task.attempts[0].id);
      const ackDeadline=Date.now()+5000;
      while(writerAgent.hasInFlightTasks()&&Date.now()<ackDeadline)await new Promise(resolve=>setTimeout(resolve,25));
      assert.equal(writerAgent.hasInFlightTasks(),false);
      assert.equal(JSON.parse((await call('local_git_write',args)).result.content[0].text).isReplay,true);
      return completed.task.result;
    };
    await remoteWrite(create);
    assert.equal(git(['rev-parse','refs/heads/feat/native-fixture']).trim(),head);
    await remoteWrite({...create,operation:'git_switch',expectedTargetHead:head});
    assert.equal(git(['symbolic-ref','--short','HEAD']).trim(),'feat/native-fixture');
    fs.writeFileSync(path.join(repo,'fixture.txt'),'after\n');
    const stage=await remoteWrite({projectId:policy.projectId,operation:'git_stage',branch:create.branch,expectedHead:head,
      files:[{path:'fixture.txt',sha256:crypto.createHash('sha256').update('after\n').digest('hex')}]});
    commit=await remoteWrite({projectId:policy.projectId,operation:'git_commit',branch:create.branch,expectedHead:head,
      paths:['fixture.txt'],expectedTree:stage.tree,message:'native fixture update'});
    assert.equal(git(['rev-parse','HEAD']).trim(),commit.head);
    assert.equal(git(['rev-parse','HEAD^']).trim(),head);
    assert.equal(git(['show','HEAD:fixture.txt']),'after\n');
    assert.equal(git(['status','--porcelain']),'');
    assert.equal(fs.existsSync(path.join(policy.protectedFenceDirectory,'git-mutation.lock')),false);
    console.log('STAGED_GIT_WRITE_NATIVE_MCP_AGENT PASS',process.arch);
  } finally {
    await writerAgent?.stop({timeoutMs:3000});
    await writerGateway.stop();
  }
  console.log('STAGED_GIT_WRITE_TASK_DISPATCH PASS',process.arch);
  console.log('APPCONTAINER_REAL_GIT_MUTATION PASS',process.arch);
  const {bindStagedGitNetworkBroker}=require('../scripts/native-staged-git-network');
  const {createNativeStagedGitAdapter}=require('../scripts/native-staged-git-adapter');
  const {executeGitNetworkIntent}=require('../scripts/execute-git-network');
  const {createPinnedGitHttpsTransport}=require('../scripts/git-https-transport');
  const {makePinnedFetchRequest,parsePinnedFetchResponse,makeCasPushRequest,verifyCasPushResponse}=require('../scripts/git-smart-http');
  // Host Git only provisions the synthetic remote and serves stateless RPC.
  // Every local pack/index/merge/bundle command uses the native AppContainer.
  const remote=path.join(root,'protected','network-fixture.git'),producer=path.join(work,'network-producer');
  const server=(args,input)=>execFileSync(hostGit,args,{cwd:work,env,input,timeout:15000,maxBuffer:32*1024*1024});
  const producerGit=(args)=>execFileSync(hostGit,args,{cwd:producer,env,encoding:'utf8',timeout:15000,maxBuffer:262144});
  const ref='refs/heads/'+create.branch;
  server(['init','--bare','-q','--object-format=sha1','--template=',remote]);
  git(['-c','protocol.file.allow=always','push',remote,ref+':'+ref]);
  fs.mkdirSync(producer);
  producerGit(['init','-q','-b',create.branch,'--object-format=sha1','--template=']);
  producerGit(['config','user.name','Synthetic Fixture']);producerGit(['config','user.email','fixture@example.invalid']);
  producerGit(['-c','protocol.file.allow=always','fetch','--no-tags',remote,ref]);
  producerGit(['reset','--hard','FETCH_HEAD']);
  fs.writeFileSync(path.join(producer,'fixture.txt'),'network second\n');
  producerGit(['add','fixture.txt']);producerGit(['commit','-qm','network second']);
  const next=producerGit(['rev-parse','HEAD']).trim();
  producerGit(['-c','protocol.file.allow=always','push',remote,ref+':'+ref]);
  const networkPolicy={projectId:policy.projectId,remotes:[{id:'fixture',url:'https://git.example.com/org/repo.git',
    approvedBranches:[create.branch],operations:['git_fetch','git_pull_ff','git_push']}]};
  const remoteHead=()=>server(['--git-dir='+remote,'rev-parse',ref]).toString().trim();
  const credentialDenied={async getCredential(){throw new Error('fixture must not access HTTPS');}};
  const networkBinding={projectId:policy.projectId,root:policy.root,async execute(executor,intent,signal){
    const transport=createPinnedGitHttpsTransport(intent,networkPolicy,credentialDenied,signal);
    const fixture=Object.freeze({...transport,async observe(){return remoteHead();},
      async fetchPinned(){return parsePinnedFetchResponse(server(['upload-pack','--stateless-rpc',remote],makePinnedFetchRequest(intent.expectedRemoteHead)));},
      async pushCas(pack){verifyCasPushResponse(server(['receive-pack','--stateless-rpc',remote],makeCasPushRequest(ref,intent.expectedRemoteHead,intent.expectedLocalHead,pack)),ref);}});
    return executeGitNetworkIntent(intent,bindStagedGitNetworkBroker(intent,networkPolicy,createNativeStagedGitAdapter(executor,policy,signal),fixture),signal);
  }};
  const network=new TaskExecutor({projects:[{projectId:policy.projectId,root:policy.root,
    permissions:{read:true,hostExecution:true,write:false,test:false,build:false}}],
    windowsJobRunnerPath:host,windowsAppContainerSid:sid,stagedGitNetworkBinding:networkBinding});
  const networkTask={backend:'local',capability:'local:git_network',requiredScope:'local:git:network'};
  const pull={projectId:policy.projectId,operation:'git_pull_ff',remoteId:'fixture',branch:create.branch,
    expectedLocalHead:commit.head,expectedRemoteHead:next};
  await assert.rejects(()=>network.executeTask({...networkTask,requiredScope:'local:git:write',payload:pull},()=>{}),/ADMISSION_DENIED/);
  await assert.rejects(()=>network.executeTask({...networkTask,capability:'local:git_write',payload:pull},()=>{}),/EXCLUSIVE/);
  const cancelled=new AbortController();cancelled.abort();
  await assert.rejects(()=>network.executeTask({...networkTask,payload:pull},()=>{},cancelled.signal),/CANCELLED/);
  const pulled=await network.executeTask({...networkTask,payload:pull},()=>{});
  assert.equal(pulled.localHead,next);assert.equal(git(['rev-parse','HEAD']).trim(),next);
  assert.equal(git(['show','HEAD:fixture.txt']),'network second\n');
  fs.writeFileSync(path.join(repo,'fixture.txt'),'network third\n');
  git(['add','fixture.txt']);git(['commit','-qm','network third']);
  const third=git(['rev-parse','HEAD']).trim();
  const pushed=await network.executeTask({...networkTask,payload:{...pull,operation:'git_push',expectedLocalHead:third,expectedRemoteHead:next}},()=>{});
  assert.equal(pushed.remoteHead,third);assert.equal(remoteHead(),third);
  assert.equal(fs.existsSync(path.join(policy.protectedFenceDirectory,'git-mutation.lock')),false);
  console.log('STAGED_GIT_NETWORK_NATIVE_TASK PASS',process.arch);
  recordItem('ac_git_worktree', 'PASS');
  });
  await verify('STAGED_TOOLCHAIN_FIXTURE',async()=>{
  const offline=canon(path.join(root,'offline-context'));
  const context={root:offline,toolDirectories:[canon(path.join(offline,'tools'))]};
  const tool=canon(path.join(offline,'tools','node.exe')), workspace=canon(path.join(offline,'work'));
  const probe=canon(path.join(offline,'tools','StagedToolchainProbe.cjs'));
  const toolchainExecutor=new TaskExecutor({projects:[],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
  const originalToolchainRun=toolchainExecutor.executeProcessWithoutShell.bind(toolchainExecutor);
  let runNumber=0;
  toolchainExecutor.executeProcessWithoutShell=async(exe,args,cwd,extra,onLog,timeout,signal,stdoutOnly,stagedContext)=>{
    const n=++runNumber;
    const diagnostics=[];let size=0;
    console.log('STAGED_TOOLCHAIN_STEP BEGIN',n);
    try {
      const result=await originalToolchainRun(exe,args,cwd,extra,line=>{
        if(line.startsWith('[STDERR]')&&size<4096) {
          const part=line.slice(0,4096-size);diagnostics.push(part);size+=part.length;
        }
        onLog(line);
      },timeout,signal,stdoutOnly,stagedContext);
      console.log('STAGED_TOOLCHAIN_STEP PASS',n);
      return result;
    } catch(error) {
      console.error('STAGED_TOOLCHAIN_STEP FAIL',n,diagnostics.join('\n'));
      throw error;
    }
  };
  const {executeStagedToolchainProfile}=require('../scripts/execute-staged-toolchain');
  const receipt=await executeStagedToolchainProfile({projectId:'fixture',profileId:'node_version'},
    {projectId:'fixture',root:offline,protectedFenceDirectory:canon(path.join(root,'protected')),toolDirectories:context.toolDirectories,
      planner:{tools:{node:tool},profiles:['node_version']},approvedArtifacts:{}},toolchainExecutor);
  assert.match(receipt.stdout,/^v[0-9]+\./);
  assert.equal(receipt.exitCode,0);
  assert.equal(fs.existsSync(path.join(root,'protected','git-mutation.lock')),false);
  console.log('STAGED_FIXED_NODE_PROFILE PASS',process.arch);
  const toolchain=await toolchainExecutor.runStagedToolchainCandidate(tool,['--preserve-symlinks-main',probe,offline,port,packageName],workspace,10000,context);
  assert.match(toolchain.stdout,/STAGED_TOOLCHAIN_ENV PASS/);
  assert.equal(fs.readFileSync(path.join(offline,'cache','pub','cache.txt'),'utf8'),'cache-fixture');
  // Independent trusted host proof after job drain. No caller-controlled path
  // reads: only exact expected private temp locations and fixed filenames.
  const proof=JSON.parse(fs.readFileSync(path.join(workspace,'temp-proof.json'),'utf8'));
  assert.deepEqual(proof.map(p=>p.key),['TEMP','TMP','TMPDIR']);
  const known=[path.join(offline,'temp'),path.join(offline,'cache','home','Packages',packageName,'AC','Temp')];
  for(const entry of proof) {
    const dir=known.find(p=>p.toLowerCase()===path.normalize(entry.path).toLowerCase());
    assert.ok(dir,'Unexpected redirected temp root');
    assert.equal(canon(dir).toLowerCase(),dir.toLowerCase());
    const file=path.join(dir,'temp-'+entry.key+'.txt');
    assert.ok(fs.lstatSync(file).isFile()&&!fs.lstatSync(file).isSymbolicLink()&&fs.lstatSync(file).nlink===1);
    assert.equal(canon(file).toLowerCase(),file.toLowerCase());
    assert.equal(fs.readFileSync(file,'utf8'),'temp-fixture');
  }
  console.log('STAGED_PRIVATE_TEMP_REDIRECTION PASS',process.arch);
  // Trusted host checks actual lock contents and preservation after job drain.
  const lockRoot=path.join(offline,'sdk','flutter-lock-probe','bin','cache');
  for(const name of ['flutter.bat.lock','lockfile']) {
    const file=path.join(lockRoot,name),stat=fs.lstatSync(file);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
    assert.equal(fs.readFileSync(file,'utf8'),'lock-probe-'+name);
    assert.equal(fs.existsSync(file+'.moved'),false);
  }
  assert.equal(fs.readFileSync(path.join(lockRoot,'flutter_tools.snapshot'),'utf8'),'protected-snapshot-fixture');
  assert.equal(fs.readFileSync(path.join(lockRoot,'engine.stamp'),'utf8'),'protected-engine-stamp-fixture');
  assert.equal(fs.existsSync(path.join(lockRoot,'unapproved.txt')),false);
  console.log('STAGED_FLUTTER_EXACT_LOCK_ACL PASS',process.arch);
  await assert.rejects(()=>toolchainExecutor.runStagedToolchainCandidate(tool,['--version'],workspace,10000,
    {...context,toolDirectories:[root]}),/LOCAL_RUNNER_REJECTED/);
  // A fixed batch wrapper outside the protected layout is still rejected.
  const foreign=path.join(work,'foreign.cmd');
  fs.writeFileSync(foreign,'@echo denied\r\n');
  await assert.rejects(()=>toolchainExecutor.runStagedToolchainCandidate(foreign,['version'],workspace,10000,context),/LOCAL_RUNNER_REJECTED/);
  fs.unlinkSync(foreign);
  const {collectStagedArtifactManifest}=require('../scripts/staged-artifact-manifest');
  const manifest=collectStagedArtifactManifest(workspace,['result.txt'],['result.txt']);
  assert.equal(manifest[0].sizeBytes,Buffer.byteLength('artifact-fixture'));
  assert.equal(manifest[0].sha256,crypto.createHash('sha256').update('artifact-fixture').digest('hex'));
  // Transfer the actual bytes from the drained workspace to a host-only
  // protected spool, and independently verify that the exported bytes survive
  // a later change to the working copy.
  const {publishStagedArtifacts,readPublishedStagedArtifact}=require('../scripts/staged-artifact-spool');
  const protectedSpool=path.join(root,'protected','artifact-spool');
  fs.mkdirSync(protectedSpool);
  const {acquireDurableStagedFence}=require('../scripts/git-mutation-fence');
  const transferFence=acquireDurableStagedFence(canon(path.join(root,'protected')),'fixture','toolchain');
  let transferred=false;
  try {
    const exported=publishStagedArtifacts(workspace,protectedSpool,'fixture','node_version',['result.txt'],['result.txt']);
    fs.writeFileSync(path.join(workspace,'result.txt'),'changed after transfer');
    assert.equal(readPublishedStagedArtifact(protectedSpool,exported,0).toString(),'artifact-fixture');
    transferred=true;
  } finally {await transferFence.finish(transferred?'release':'quarantine');}
  console.log('STAGED_ARTIFACT_PROTECTED_TRANSFER PASS',process.arch);
  // The exact drained node_version stdout is the only approved diagnostic
  // artifact; do not reuse an output from the earlier AppContainer probe.
  // Prove a stale output is rejected without deletion or process launch.
  const freshFence=path.join(root,'protected','fresh-fence'),freshSpool=path.join(root,'protected','fresh-spool');
  fs.mkdirSync(freshFence);fs.mkdirSync(freshSpool);
  const freshPolicy={projectId:'fixture',root:offline,protectedFenceDirectory:canon(freshFence),
    protectedArtifactDirectory:canon(freshSpool),toolDirectories:context.toolDirectories,
    planner:{tools:{node:tool},profiles:['node_version']},approvedArtifacts:{node_version:['stdout.txt']}};
  const stale=path.join(workspace,'stdout.txt');
  fs.writeFileSync(stale,'stale-fixture');
  const beforeRuns=runNumber;
  await assert.rejects(()=>executeStagedToolchainProfile({projectId:'fixture',profileId:'node_version'},freshPolicy,toolchainExecutor),/OUTPUT_ALREADY_EXISTS/);
  assert.equal(runNumber,beforeRuns);
  assert.equal(fs.readFileSync(stale,'utf8'),'stale-fixture');
  assert.equal(fs.existsSync(path.join(freshFence,'git-mutation.lock')),false);
  assert.deepEqual(fs.readdirSync(freshSpool),[]);
  fs.unlinkSync(stale); // fixture-owned file, not production cleanup
  console.log('STAGED_TOOLCHAIN_STALE_OUTPUT_DENIED PASS',process.arch);
  const {createStagedArtifactAgentBinding}=require('../scripts/execute-staged-toolchain');
  const {planOfflineRunners}=require('../scripts/plan-offline-runners');
  const {GatewayServer}=require('../dist/gateway/server');
  const {LocalAgentClient}=require('../dist/local-agent/client');
  const fenceRoot=path.join(root,'protected','agent-fence'),spoolRoot=path.join(root,'protected','agent-spool');
  const gatewayRoot=path.join(root,'protected','agent-gateway');
  for(const dir of [fenceRoot,spoolRoot,gatewayRoot]) fs.mkdirSync(dir);
  // Phase 4: copy only the actual npm distribution bundled with the native
  // hosted Node executable. Never use a fake npm wrapper, user npmrc, global
  // package cache, network install, production credential or writable tool path.
  const nodeDistribution=canon(path.dirname(process.execPath));
  const npmSource=path.join(nodeDistribution,'node_modules','npm');
  const npmWrapper=path.join(nodeDistribution,'npm.cmd');
  const npmDestination=path.join(offline,'tools','node_modules','npm');
  let stagedEntries=0,stagedBytes=0;
  function copyNpmEntry(source,destination,depth=0) {
    assert.ok(depth<=24 && ++stagedEntries<=20000,'Bundled npm staging bounds');
    const info=fs.lstatSync(source);
    assert.ok(!info.isSymbolicLink()&&canon(source).toLowerCase()===path.resolve(source).toLowerCase(),'Bundled npm reparse path denied');
    if(info.isDirectory()) {
      fs.mkdirSync(destination);
      for(const name of fs.readdirSync(source)) copyNpmEntry(path.join(source,name),path.join(destination,name),depth+1);
    } else {
      assert.ok(info.isFile(),'Bundled npm nonregular file denied');
      stagedBytes+=info.size;
      assert.ok(stagedBytes<=128*1024*1024,'Bundled npm byte limit');
      fs.copyFileSync(source,destination,fs.constants.COPYFILE_EXCL);
    }
  }
  fs.mkdirSync(path.dirname(npmDestination));
  copyNpmEntry(npmSource,npmDestination);
  const stagedWrapper=path.join(offline,'tools','npm.cmd');
  copyNpmEntry(npmWrapper,stagedWrapper);
  const npmManifest=JSON.parse(fs.readFileSync(path.join(npmDestination,'package.json'),'utf8'));
  assert.equal(npmManifest.name,'npm');
  assert.match(npmManifest.version,/^[0-9]+\.[0-9]+\.[0-9]+/);
  assert.ok(fs.existsSync(path.join(npmDestination,'bin','npm-cli.js')));
  console.log('STAGED_REAL_NPM_DISTRIBUTION',process.arch,npmManifest.version,stagedEntries,stagedBytes);
  // The native compatibility branch may admit only exact fixed vectors, not
  // arbitrary npm operations, extra flags or a near-match of the quoted tail.
  for(const denied of [['--offline','--ignore-scripts','run','unapproved'],['--offline','--ignore-scripts','test','--force'],['install']]) {
    await assert.rejects(()=>toolchainExecutor.runStagedToolchainCandidate(canon(stagedWrapper),denied,workspace,10000,context),/LOCAL_RUNNER_REJECTED/);
  }
  console.log('STAGED_NPM_FIXED_VECTOR_NEGATIVES PASS',process.arch);

  // A dependency-free actual package, not a synthetic stdout-only profile.
  // The child scripts alone create their approved, exclusive fresh outputs.
  const fixtureInput={left:17,right:25};
  const expectedBuild={schemaVersion:1,sum:42,product:425};
  const expectedTest={schemaVersion:1,tests:2,passed:2,failed:0};
  fs.writeFileSync(path.join(workspace,'package.json'),JSON.stringify({
    name:'devspace-phase4-fixture',version:'1.0.0',private:true,
    scripts:{build:'node --preserve-symlinks-main build.cjs',test:'node --preserve-symlinks-main test.cjs'}
  }),{flag:'wx'});
  fs.writeFileSync(path.join(workspace,'input.json'),JSON.stringify(fixtureInput),{flag:'wx'});
  fs.writeFileSync(path.join(workspace,'logic.cjs'),"exports.calculate=(left,right)=>({sum:left+right,product:left*right});\n",{flag:'wx'});
  fs.writeFileSync(path.join(workspace,'build.cjs'),
    "const fs=require('node:fs');const {calculate}=require('./logic.cjs');const {left,right}=JSON.parse(fs.readFileSync('input.json','utf8'));fs.writeFileSync('build-result.json',JSON.stringify({schemaVersion:1,...calculate(left,right)}),{flag:'wx'});\n",{flag:'wx'});
  fs.writeFileSync(path.join(workspace,'test.cjs'),
    "const fs=require('node:fs');const assert=require('node:assert/strict');const {calculate}=require('./logic.cjs');assert.deepEqual(calculate(17,25),{sum:42,product:425});assert.deepEqual(calculate(-2,3),{sum:1,product:-6});fs.writeFileSync('test-result.json',JSON.stringify({schemaVersion:1,tests:2,passed:2,failed:0}),{flag:'wx'});\n",{flag:'wx'});
  const py=require('./windows-staged-python-fixture.cjs').stagePythonFixture(offline,workspace,port);
  const dependency=require('./windows-staged-npm-ci-fixture.cjs').stageNpmCiFixture(workspace,npmSource,offline);
  const jdk=require('./windows-staged-java-fixture.cjs').stageJavaFixture(offline);
  const gradle=require('./windows-staged-gradle-fixture.cjs').stageGradleFixture(offline,workspace,jdk,port);
  const android=require('./windows-staged-android-fixture.cjs').stageAndroidFixture(offline);
  const planner={tools:{node:tool,npm:canon(stagedWrapper),python:py.python,java:jdk.java,gradle:gradle.wrapper},profiles:['node_version','npm_test','npm_build','npm_ci_offline','python_version','python_pytest','java_version','gradle_test'],allowDependencyMutation:true};
  const approvedArtifacts={node_version:['stdout.txt'],npm_test:['test-result.json'],npm_build:['build-result.json'],
    npm_ci_offline:[dependency.artifact],python_version:['python-version.txt'],python_pytest:['pytest-result.json'],java_version:['java-version.txt'],gradle_test:['gradle-test-result.json']};
  const toolDirectories=[...context.toolDirectories,py.toolDirectory,jdk.toolDirectory];
  if(android.status==='native') {
    planner.tools.adb=android.adb;planner.profiles.push('adb_version');
    approvedArtifacts.adb_version=['adb-version.txt'];toolDirectories.push(android.toolDirectory);
  }
  const binding=createStagedArtifactAgentBinding({projectId:'fixture',root:offline,protectedFenceDirectory:canon(fenceRoot),
    protectedArtifactDirectory:canon(spoolRoot),toolDirectories,planner,approvedArtifacts});
  const gateway=new GatewayServer({port:0,host:'127.0.0.1',storageDir:gatewayRoot,masterSecret:'native-artifact-fixture-secret',
    kaggleMockMode:true,enableStagedArtifactTransfer:true,stagedToolchainRules:Object.entries(approvedArtifacts).map(([profileId,files])=>({actorId:'native-artifact-client',targetDeviceId:'native-artifact-device',projectId:'fixture',profileId,approvedArtifacts:files.map(file=>path.posix.basename(file))}))});
  let agent;
  // Fixture-only diagnostics on the actual Agent-owned executor (not the earlier direct probe).
  // The hosted fixture contains no production config or credentials. Preserve stdout-only
  // result semantics and cap diagnostics; never weaken the native job or ACL checks.
  const originalAgentProcess=TaskExecutor.prototype.executeProcessWithoutShell;
  let activeProfile,lastProfileDiagnostics={profile:'',output:''};
  TaskExecutor.prototype.executeProcessWithoutShell=async function(exe,args,cwd,extra,onLog,timeout,signal,stdoutOnly,stagedContext) {
    if(!activeProfile||!stagedContext||path.resolve(stagedContext.root).toLowerCase()!==offline.toLowerCase()||
       ![tool,canon(stagedWrapper),py.python,jdk.java,gradle.wrapper,...(android.status==='native'?[android.adb]:[])].some(candidate=>candidate.toLowerCase()===path.resolve(exe).toLowerCase()))
      return originalAgentProcess.call(this,exe,args,cwd,extra,onLog,timeout,signal,stdoutOnly,stagedContext);
    const profile=activeProfile, diagnostics=[];
    let captured=0;
    try {
      const result=await originalAgentProcess.call(this,exe,args,cwd,extra,line=>{
        if(captured<4096) {
          const part=String(line).slice(0,4096-captured);
          diagnostics.push(part.split(root).join('<FIXTURE_ROOT>').split(nodeDistribution).join('<NODE_DISTRIBUTION>'));
          captured+=part.length;
        }
        onLog(line);
      },timeout,signal,stdoutOnly,stagedContext);
      lastProfileDiagnostics={profile,output:diagnostics.join('\n')};
      console.log('PHASE4_NATIVE_PROFILE_PROCESS PASS',profile,process.arch,result.exitCode);
      return result;
    } catch(error) {
      lastProfileDiagnostics={profile,output:diagnostics.join('\n')};
      console.error('PHASE4_NATIVE_PROFILE_PROCESS FAIL',profile,process.arch,lastProfileDiagnostics.output);
      throw error;
    }
  };
  try {
    await gateway.start();
    const dev=gateway.authManager.registerDevice('Native Artifact Agent','windows',['local:execute:test','local:execute:build'],'native-artifact-device');
    const project={projectId:'fixture',root:offline,permissions:{read:true,test:true,build:true,hostExecution:true,write:false},
      commands:planOfflineRunners(planner).commands};
    agent=new LocalAgentClient({gatewayUrl:'ws://127.0.0.1:'+gateway.httpServer.address().port+'/ws/agent',deviceId:dev.deviceId,
      token:dev.token,projects:[project],windowsJobRunnerPath:host,windowsAppContainerSid:sid,stagedArtifactBinding:binding,
      heartbeatIntervalMs:1000,pollIntervalMs:200});
    agent.start();
    const deadline=Date.now()+10000;
    let registered;
    while(Date.now()<deadline) {
      registered=gateway.connectionManager.getAgent(dev.deviceId);
      if(registered?.supportsArtifactTransfer&&registered.executionPolicyRevision)break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.ok(registered?.supportsArtifactTransfer&&registered.executionPolicyRevision,'Agent must negotiate staged transfer');
    const token=gateway.authManager.generateToken('native-artifact-client','client',['mcp:access','tasks:submit','tasks:read','local:execute:test','local:execute:build']).token;
    async function submitProfile(profileId, allowBlockedClassifier) {
    activeProfile=profileId;
    const output=approvedArtifacts[profileId][0];
    assert.equal(fs.existsSync(path.join(workspace,output)),false,'Output must not exist before submission');
    const submission=await fetch('http://127.0.0.1:'+gateway.httpServer.address().port+'/mcp',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'local_staged_toolchain',
        arguments:{targetDeviceId:dev.deviceId,clientRequestId:'native-artifact-run-'+profileId,projectId:'fixture',profileId}}})
    });
    const submitted=await submission.json();
    assert.equal(submission.status,200,JSON.stringify(submitted));
    const task=JSON.parse(submitted.result.content[0].text);
    assert.equal(task.isReplay,false);
    assert.equal(task.task.metadata.stagedAdmission.actorId,'native-artifact-client');
    const completed=await gateway.taskStore.waitForTask(task.taskId,{timeoutMs:profileId==='gradle_test'?180000:30000});
    assert.equal(completed.timedOut,false);
    const ackDeadline=Date.now()+5000;
    while(agent.hasInFlightTasks()&&Date.now()<ackDeadline)await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(agent.hasInFlightTasks(),false,'Agent terminal ACK and cleanup must complete');
    if(allowBlockedClassifier && completed.task.status==='failed') {
      assert.equal(lastProfileDiagnostics.profile,profileId);
      assert.equal(fs.existsSync(path.join(workspace,output)),false,'Blocked profile must not publish output');
      assert.equal(fs.existsSync(path.join(fenceRoot,'git-mutation.lock')),true,'Failed staged profile must quarantine writer fence');
      assert.deepEqual(fs.readdirSync(spoolRoot),[]);
      const replayRes=await fetch('http://127.0.0.1:'+gateway.httpServer.address().port+'/mcp',{
        method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'local_staged_toolchain',
          arguments:{targetDeviceId:dev.deviceId,clientRequestId:'native-artifact-fence-check-'+profileId,projectId:'fixture',profileId}}})
      });
      const replaySub=await replayRes.json();
      assert.equal(replayRes.status,200,JSON.stringify(replaySub));
      const replayTask=JSON.parse(replaySub.result.content[0].text);
      const replayDone=await gateway.taskStore.waitForTask(replayTask.taskId,{timeoutMs:10000});
      assert.equal(replayDone.timedOut,false);
      assert.equal(replayDone.task.status,'failed');
      assert.equal(replayDone.task.error?.code,'GIT_MUTATION_FENCE_HELD');
      const replayAckDeadline=Date.now()+5000;
      while(agent.hasInFlightTasks()&&Date.now()<replayAckDeadline)await new Promise(resolve=>setTimeout(resolve,25));
      assert.equal(agent.hasInFlightTasks(),false,'Fence rejection replay must drain');
      return allowBlockedClassifier({
        status: completed.task.status,
        errorCode: completed.task.error?.code,
        diagnostics: lastProfileDiagnostics.output,
      });
    }
    assert.equal(completed.task.status,'succeeded',JSON.stringify(completed.task.error));
    assert.equal(completed.task.artifacts.length,1);
    const artifact=completed.task.artifacts[0];
    const transferred=gateway.artifactStore.getArtifactContent(artifact.id);
    const generated=fs.readFileSync(path.join(workspace,output));
    assert.deepEqual(transferred,generated,'Transferred bytes must equal actual fresh child output');
    const metadata=gateway.artifactStore.getArtifactMetadata(artifact.id);
    assert.equal(metadata.sha256,crypto.createHash('sha256').update(generated).digest('hex'));
    assert.equal(metadata.sizeBytes,generated.length);
    if(profileId==='node_version') assert.equal(generated.toString().trim(),process.version);
    else if(profileId==='python_version') assert.equal(generated.toString().trim(),py.version);
    else if(profileId==='npm_ci_offline') dependency.verify(generated);
    else if(profileId==='java_version') assert.equal(generated.toString(),jdk.expected);
    else if(profileId==='adb_version') {
      assert.match(generated.toString(),/^Android Debug Bridge [0-9]+\.[0-9]+\.[0-9]+\nVersion 37\.0\.3(?:-[0-9]+)?\n$/);
      android.verify();
    }
    else if(profileId==='gradle_test') gradle.verify(generated);
    else assert.deepEqual(JSON.parse(generated.toString()),profileId==='python_pytest'?py.expected:profileId==='npm_test'?expectedTest:expectedBuild);
    assert.equal(completed.task.attempts.length,1);
    assert.equal(completed.task.result.artifactReceipt.attemptId,completed.task.attempts[0].id);
    assert.equal(fs.existsSync(path.join(fenceRoot,'git-mutation.lock')),false);
    assert.deepEqual(fs.readdirSync(spoolRoot),[]);
    console.log('STAGED_REAL_PROFILE_MCP_ARTIFACT PASS',profileId,process.arch);
    return { status: 'PASS' };
    }
    await submitProfile('node_version');
    console.log('STAGED_TOOLCHAIN_NATIVE_MCP_AGENT PASS',process.arch);
    console.log('STAGED_ARTIFACT_NATIVE_AGENT_WEBSOCKET PASS',process.arch);
    await submitProfile('npm_ci_offline');
    console.log('PHASE4_REAL_NPM_CI_OFFLINE_MCP PASS',process.arch);
    await submitProfile('npm_test');
    await submitProfile('npm_build');
    console.log('PHASE4_REAL_NPM_TEST_BUILD_MCP PASS',process.arch,npmManifest.version);
    recordItem('ac_node_npm', 'PASS', { npmVersion: npmManifest.version });
    await submitProfile('python_version');
    await submitProfile('python_pytest');
    assert.equal(fs.existsSync(path.join(py.toolDirectory,'python-write-denied.txt')),false);
    console.log('PHASE4_REAL_PYTHON_PYTEST_MCP PASS',process.arch,py.version);
    recordItem('ac_python_pytest', 'PASS', { pythonVersion: py.version });
    await submitProfile('java_version');
    // Independently verify that the same package cannot modify the staged JDK or Gradle SDK.
    const writeProbe=await toolchainExecutor.runStagedToolchainCandidate(tool,['-e',
      "const fs=require('node:fs');try{fs.writeFileSync(process.argv[1],'denied',{flag:'wx'});process.exitCode=9}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e;console.log('JDK_WRITE_DENIED')}",
      path.join(jdk.destination,'java-write-denied.txt')],workspace,10000,context);
    assert.match(writeProbe.stdout,/JDK_WRITE_DENIED/);
    assert.equal(fs.existsSync(path.join(jdk.destination,'java-write-denied.txt')),false);
    acSecurityProbes.jdkWriteDenied=true;
    const gradleSdkDir=canon(path.join(offline,'sdk','gradle'));
    const gradleWriteProbe=await toolchainExecutor.runStagedToolchainCandidate(tool,['-e',
      "const fs=require('node:fs');try{fs.writeFileSync(process.argv[1],'denied',{flag:'wx'});process.exitCode=9}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e;console.log('GRADLE_SDK_WRITE_DENIED')}",
      path.join(gradleSdkDir,'gradle-write-denied.txt')],workspace,10000,context);
    assert.match(gradleWriteProbe.stdout,/GRADLE_SDK_WRITE_DENIED/);
    assert.equal(fs.existsSync(path.join(gradleSdkDir,'gradle-write-denied.txt')),false);
    acSecurityProbes.gradleSdkWriteDenied=true;
    console.log('PHASE4_REAL_JAVA_VERSION_MCP PASS',process.arch);
    recordItem('ac_java_version', 'PASS', { jdkVersion: jdk.expected.trim() });
    if(android.status==='native') {
      await submitProfile('adb_version');
      console.log('PHASE4_REAL_ADB_VERSION_MCP PASS',process.arch);
      recordItem('ac_android_platform_tools', 'PASS', { adbArch: android.architecture });
    } else {
      console.log('PHASE4_ANDROID_PLATFORM_TOOLS',android.status,'(not PASS)',android.architecture||android.arch,process.arch);
      recordItem('ac_android_platform_tools', 'BLOCKED', { reason: android.status, binaryArch: android.architecture || android.arch });
    }
    const gradleOutcome=await submitProfile('gradle_test',({status,errorCode,diagnostics})=>
      classifyGradleOutcome({status,errorCode,diagnostics,appContainerDosPathAvailable,probes:acSecurityProbes}));
    if(gradleOutcome.status==='PASS') {
      console.log('PHASE4_REAL_GRADLE_TEST_MCP PASS',process.arch);
      recordItem('ac_gradle_test','PASS');
    } else {
      console.log('PHASE4_APPCONTAINER_GRADLE_TEST',gradleOutcome.reason,'(not PASS)',process.arch);
      recordItem('ac_gradle_test','BLOCKED',{reason:gradleOutcome.reason,driveRootListDenied:acSecurityProbes.driveRootListDenied,dosCanonicalizationError:acSecurityProbes.dosCanonicalizationError});
    }
  } finally {
    activeProfile=undefined;
    TaskExecutor.prototype.executeProcessWithoutShell=originalAgentProcess;
    await agent?.stop({timeoutMs:3000});
    await gateway.stop();
  }
  console.log('STAGED_TOOLCHAIN_ARTIFACT PASS',process.arch);
  });
  await verify('STAGED_ANDROID_DIRECT_APK',async()=>{
    const executor=new TaskExecutor({projects:[],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
    const apkOutcome=await require('./windows-staged-android-apk-fixture.cjs').runAndroidApkFixture(root,executor);
    if(apkOutcome?.status==='BLOCKED') {
      recordItem('ac_android_apk','BLOCKED',{reason:apkOutcome.reason,aapt2Arch:apkOutcome.aapt2Arch,aapt2CompileLinkPassed:apkOutcome.aapt2CompileLinkPassed,zipfsProbeConfirmed:apkOutcome.zipfsProbeConfirmed,partialApkQuarantined:apkOutcome.partialApkQuarantined});
    } else {
      recordItem('ac_android_apk','PASS',{receipt:apkOutcome?.receipt});
    }
  });
  await verify('STAGED_IPC_BOUNDARY',async()=>{
    const offline=canon(path.join(root,'offline-context')),workspace=canon(path.join(offline,'work'));
    const toolsDir=canon(path.join(offline,'tools')),node=canon(path.join(toolsDir,'node.exe'));
    const probe=path.join(toolsDir,'StagedIpcProbe.cjs');
    fs.copyFileSync(path.join(__dirname,'windows-staged-ipc-probe.cjs'),probe,fs.constants.COPYFILE_EXCL);
    const executor=new TaskExecutor({projects:[],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
    const result=await executor.runStagedToolchainCandidate(node,['--preserve-symlinks-main',canon(probe),'probe',port],workspace,30000,
      {root:offline,toolDirectories:[toolsDir]});
    assert.equal(result.exitCode,0);assert.equal(result.outputTruncated,false);
    const matches=result.stdout.split(/\r?\n/).filter(line=>line.startsWith('IPC_BOUNDARY_OBSERVATION '));
    assert.equal(matches.length,1);
    const observation=JSON.parse(matches[0].slice('IPC_BOUNDARY_OBSERVATION '.length));
    assert.equal(observation.arch,process.arch);assert.equal(observation.stdio,'ok');
    assert.equal(observation.schemaVersion,1);
    for(const field of ['pipe','globalPipe','tcp']){
      assert.ok(['listen','connect'].includes(observation[field].stage));
      assert.match(observation[field].status,/^[a-zA-Z0-9_-]{1,64}$/);
    }
    assert.equal(observation.globalPipe.stage,'listen');
    assert.equal(observation.globalPipe.preExisting,false);
    // Note: libuv uv_pipe_bind passes FILE_FLAG_FIRST_PIPE_INSTANCE and maps ERROR_ACCESS_DENIED (5) to EADDRINUSE.
    assert.ok(['EACCES','EPERM','EADDRINUSE'].includes(observation.globalPipe.status),
      'Global named pipe namespace must be denied inside AppContainer: '+JSON.stringify(observation.globalPipe));
    acSecurityProbes.localPipeAllowed=observation.pipe.status==='ok';
    acSecurityProbes.globalPipeDenied=observation.globalPipe.preExisting===false&&['EACCES','EPERM','EADDRINUSE'].includes(observation.globalPipe.status);
    acSecurityProbes.globalPipeError=observation.globalPipe.status;
    assert.match(observation.host,/^[a-zA-Z0-9_-]{1,64}$/);
    // A same-package transport observation is not Flutter/Gradle acceptance.
    console.log('PHASE4_NATIVE_IPC_OBSERVATION',JSON.stringify(observation));
    recordItem('ac_ipc_boundary','PASS',observation);
  });
  await verify('STAGED_DART_FIXTURE',async()=>{
    const fs=require('node:fs'),canon=p=>fs.realpathSync(p);
    const offline=canon(path.join(root,'offline-context')),workspace=canon(path.join(offline,'work'));
    const dart=require('./windows-staged-dart-fixture.cjs').stageDartFixture(offline,workspace);
    const fence=path.join(root,'protected','dart-fence'),spool=path.join(root,'protected','dart-spool');
    fs.mkdirSync(fence);fs.mkdirSync(spool);
    const {executeStagedToolchainProfile}=require('../scripts/execute-staged-toolchain');
    const {readPublishedStagedArtifact}=require('../scripts/staged-artifact-spool');
    const policy={projectId:'dart-fixture',root:offline,protectedFenceDirectory:canon(fence),protectedArtifactDirectory:canon(spool),
      toolDirectories:[dart.toolDirectory],planner:{tools:{dart:dart.dart},profiles:['dart_pub_get_offline','dart_analyze','dart_format_check'],
        workingRelativePath:'dart-fixture',allowDependencyMutation:true},approvedArtifacts:{dart_pub_get_offline:['dart-fixture/pubspec.lock']}};
    const executor=new TaskExecutor({projects:[],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
    const originalDartRun=executor.executeProcessWithoutShell.bind(executor);
    let lastDartOutcome={exitCode:null,errorCode:null,output:''};
    executor.executeProcessWithoutShell=async(exe,args,cwd,extra,onLog,timeout,signal,stdoutOnly,stagedContext)=>{
      const diagnostics=[];let size=0;
      try{
        const res=await originalDartRun(exe,args,cwd,extra,line=>{
          if(size<4096){const part=String(line).slice(0,4096-size);diagnostics.push(part.split(root).join('<FIXTURE_ROOT>'));size+=part.length;}
          onLog(line);
        },timeout,signal,stdoutOnly,stagedContext);
        lastDartOutcome={exitCode:res.exitCode,errorCode:null,output:diagnostics.join('\n')};
        return res;
      } catch(error){
        lastDartOutcome={exitCode:error?.exitCode??null,errorCode:error?.code||null,output:diagnostics.join('\n')};
        console.error('STAGED_DART_NATIVE_DIAGNOSTICS',lastDartOutcome.output);
        throw error;
      }
    };
    // Negative write test: use the already staged native Node probe, not
    // user-controlled Dart code or a host-side permission simulation.
    const node=canon(path.join(offline,'tools','node.exe'));
    const denied=await executor.runStagedToolchainCandidate(node,['-e',
      "const fs=require('node:fs');try{fs.writeFileSync(process.argv[1],'bad',{flag:'wx'});process.exitCode=9}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e;console.log('DART_SDK_WRITE_DENIED')}",
      path.join(dart.destination,'write-denied.txt')],dart.workdir,10000,{root:offline,toolDirectories:[dart.toolDirectory]});
    assert.match(denied.stdout,/DART_SDK_WRITE_DENIED/);
    assert.equal(fs.existsSync(path.join(dart.destination,'write-denied.txt')),false);
    acSecurityProbes.dartSdkWriteDenied=true;
    const dartVer=await executor.runStagedToolchainCandidate(dart.dart,['--version'],dart.workdir,10000,{root:offline,toolDirectories:[dart.toolDirectory]});
    assert.equal(dartVer.exitCode,0);
    assert.match(dartVer.stdout+dartVer.stderr,/3\.11\.5/);
    const run=profileId=>executeStagedToolchainProfile({projectId:'dart-fixture',profileId},policy,executor);
    let pub;
    try {
      pub=await run('dart_pub_get_offline');
    } catch(error) {
      assert.equal(fs.existsSync(path.join(dart.workdir,'pubspec.lock')),false);
      assert.equal(fs.existsSync(path.join(dart.workdir,'.dart_tool','package_config.json')),false);
      assert.deepEqual(fs.readdirSync(spool),[]);
      assert.equal(fs.existsSync(path.join(fence,'git-mutation.lock')),true,'Failed dart_pub_get_offline must quarantine writer fence');
      await assert.rejects(()=>run('dart_pub_get_offline'),/GIT_MUTATION_FENCE_HELD/);
      const pubClassified=classifyDartPubOutcome({
        status:'failed',
        errorCode:error?.code||lastDartOutcome.errorCode,
        diagnostics:lastDartOutcome.output,
        appContainerDosPathAvailable,
        probes:acSecurityProbes,
      });
      console.log('PHASE4_APPCONTAINER_DART',pubClassified.reason,'(not PASS)',process.arch);
      recordItem('ac_dart','BLOCKED',{reason:pubClassified.reason,versionWorks:true,dosCanonicalizationError:acSecurityProbes.dosCanonicalizationError});
      return;
    }
    assert.equal(pub.exitCode,0);assert.equal(pub.artifacts.length,1);
    const exported=readPublishedStagedArtifact(canon(spool),pub.artifactReceipt,0);
    const lock=dart.verifyPub(exported);
    assert.equal(fs.existsSync(path.join(fence,'git-mutation.lock')),false);
    const format=await run('dart_format_check');
    assert.equal(format.exitCode,0);assert.match(format.stdout,/0 changed/);
    assert.equal(fs.existsSync(path.join(fence,'git-mutation.lock')),false);
    try {
      const analyzed=await run('dart_analyze');
      assert.equal(analyzed.exitCode,0);assert.match(analyzed.stdout,/No issues found!/);
      dart.verifyUnchanged(lock);
      assert.equal(fs.existsSync(path.join(fence,'git-mutation.lock')),false);
      console.log('PHASE4_REAL_DART_OFFLINE_PUB_FORMAT_ANALYZE PASS',process.arch);
      recordItem('ac_dart','PASS',{versionWorks:true,pubGetOfflineWorks:true,formatCheckWorks:true,analyzeWorks:true});
    } catch(error) {
      dart.verifyUnchanged(lock);
      assert.equal(fs.existsSync(path.join(fence,'git-mutation.lock')),true,'Failed dart_analyze must quarantine writer fence');
      await assert.rejects(()=>run('dart_analyze'),/GIT_MUTATION_FENCE_HELD/);
      const analyzeClassified=classifyDartAnalyzeOutcome({
        status:'failed',
        errorCode:error?.code||lastDartOutcome.errorCode,
        diagnostics:lastDartOutcome.output,
        probes:acSecurityProbes,
      });
      console.log('PHASE4_REAL_DART_OFFLINE_PUB_FORMAT PASS',process.arch);
      console.log('PHASE4_APPCONTAINER_DART_ANALYZE',analyzeClassified.reason,'(not PASS)',process.arch);
      recordItem('ac_dart','BLOCKED',{reason:analyzeClassified.reason,pubGetOfflineWorks:true,formatCheckWorks:true,globalPipeError:acSecurityProbes.globalPipeError});
    }
  });
  await verify('STAGED_FLUTTER_REAL_VERSION',async()=>{
    assert.ok(['x64','arm64'].includes(process.arch));
    const offline=canon(path.join(root,'offline-context'));
    const {inspectPreparedFlutterSnapshot,FLUTTER_SNAPSHOT_PIN:P}=require('../scripts/flutter-snapshot-contract');
    const {executePreparedFlutterDiagnostic,executePreparedFlutterProjectProfile}=require('../scripts/execute-flutter-snapshot-diagnostic');
    const plan=inspectPreparedFlutterSnapshot(offline,process.arch);
    const fence=path.join(root,'protected','flutter-fence');fs.mkdirSync(fence);
    const prefix=path.basename(path.dirname(path.dirname(hostGit))).toLowerCase();
    assert.ok(['mingw64','clangarm64','ucrt64','clang64'].includes(prefix),'Unexpected hosted Git prefix');
    const gitDirectory=canon(path.join(offline,'tools','git-dist',prefix,'bin'));
    const flutterExecutor=new TaskExecutor({projects:[],windowsJobRunnerPath:host,windowsAppContainerSid:sid});
    const originalFlutterRun=flutterExecutor.executeProcessWithoutShell.bind(flutterExecutor);
    let lastFlutterOutcome={exitCode:null,errorCode:null,output:''};
    flutterExecutor.executeProcessWithoutShell=async(exe,args,cwd,extra,onLog,timeout,signal,stdoutOnly,stagedContext)=>{
      const diagnostics=[];let size=0;
      try{
        const res=await originalFlutterRun(exe,args,cwd,extra,line=>{
          if(size<4096){const part=String(line).slice(0,4096-size);diagnostics.push(part.split(root).join('<FIXTURE_ROOT>'));size+=part.length;}
          onLog(line);
        },timeout,signal,stdoutOnly,stagedContext);
        lastFlutterOutcome={exitCode:res.exitCode,errorCode:null,output:diagnostics.join('\n')};
        return res;
      } catch(error){
        lastFlutterOutcome={exitCode:error?.exitCode??null,errorCode:error?.code||null,output:diagnostics.join('\n')};
        console.error('STAGED_FLUTTER_NATIVE_DIAGNOSTICS',lastFlutterOutcome.output);
        throw error;
      }
    };
    const node=canon(path.join(offline,'tools','node.exe'));
    const denied=await flutterExecutor.runStagedToolchainCandidate(node,['-e',
      "const fs=require('node:fs');try{fs.writeFileSync(process.argv[1],'bad',{flag:'wx'});process.exitCode=9}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e;console.log('FLUTTER_SDK_WRITE_DENIED')}",
      path.join(plan.sdk,'bin','cache','unauthorized.txt')],canon(path.join(offline,'work')),10000,{root:offline,toolDirectories:[gitDirectory]});
    assert.match(denied.stdout,/FLUTTER_SDK_WRITE_DENIED/);
    assert.equal(fs.existsSync(path.join(plan.sdk,'bin','cache','unauthorized.txt')),false);
    acSecurityProbes.flutterSdkWriteDenied=true;
    const policy={root:offline,protectedFenceDirectory:canon(fence),toolDirectories:[gitDirectory],seal:plan.seal,allowDependencyMutation:true};
    await assert.rejects(()=>executePreparedFlutterProjectProfile('flutter_pub_get_offline',{...policy,allowDependencyMutation:false},flutterExecutor),/MUTATION_DENIED/);
    await assert.rejects(()=>executePreparedFlutterProjectProfile('flutter_test',policy,flutterExecutor),/FLUTTER_TEST_PREPARED_SANDBOX_BLOCKED/);
    console.log('PHASE4_FLUTTER_TEST BLOCKED_PREPARED_SANDBOX (not PASS)');
    recordItem('ac_flutter_test_profile','BLOCKED',{reason:appContainerDosPathAvailable?'FLUTTER_TEST_PREPARED_SANDBOX_BLOCKED':'P0_DOS_CANONICALIZATION_AND_PREPARED_SANDBOX_BLOCKED'});
    let diag;
    try {
      diag=await executePreparedFlutterDiagnostic({root:offline,protectedFenceDirectory:canon(fence),
        toolDirectories:[gitDirectory],seal:plan.seal},flutterExecutor);
    } catch(error) {
      assert.equal(fs.existsSync(path.join(fence,'git-mutation.lock')),true,'Uncertain Flutter child must quarantine writer fence');
      await assert.rejects(()=>executePreparedFlutterDiagnostic({root:offline,protectedFenceDirectory:canon(fence),
        toolDirectories:[gitDirectory],seal:plan.seal},flutterExecutor),/GIT_MUTATION_FENCE_HELD/);
      assert.deepEqual(inspectPreparedFlutterSnapshot(offline,process.arch,plan.seal).seal,plan.seal);
      const flutterClassified=classifyFlutterDiagnosticOutcome({
        status:'failed',
        errorCode:error?.code||lastFlutterOutcome.errorCode,
        thrownMessage:error?.message,
        diagnostics:lastFlutterOutcome.output,
        appContainerDosPathAvailable,
        probes:acSecurityProbes,
      });
      console.log('PHASE4_APPCONTAINER_FLUTTER_SNAPSHOT BLOCKED (not PASS)',process.arch,flutterClassified.reason);
      recordItem('ac_flutter_snapshot','BLOCKED',{reason:flutterClassified.reason,dosCanonicalizationError:acSecurityProbes.dosCanonicalizationError,globalPipeError:acSecurityProbes.globalPipeError});
      return;
    }
    // A successful version probe is not full project acceptance. Restore the
    // original positive checks, including the normalized JSON contract.
    assert.equal(diag.exitCode,0);
    const version=JSON.parse(diag.diagnostic);
    assert.equal(version.flutter,P.flutter);assert.equal(version.dart,P.dart);
    assert.equal(version.frameworkRevision,P.framework);assert.equal(version.channel,'stable');
    assert.equal(fs.existsSync(path.join(fence,'git-mutation.lock')),false);
    assert.deepEqual(inspectPreparedFlutterSnapshot(offline,process.arch,plan.seal).seal,plan.seal);
    console.log('PHASE4_FLUTTER_REAL_NATIVE_SNAPSHOT_VERSION PASS',process.arch);
    const project=canon(path.join(offline,'work','flutter-fixture'));
    const source=path.join(project,'lib','fixture.dart'),manifest=path.join(project,'pubspec.yaml');
    const sourceBefore=fs.readFileSync(source),manifestBefore=fs.readFileSync(manifest);
    const lock=path.join(project,'pubspec.lock'),config=path.join(project,'.dart_tool','package_config.json');
    assert.equal(fs.existsSync(lock),false);assert.equal(fs.existsSync(config),false);
    const pub=await executePreparedFlutterProjectProfile('flutter_pub_get_offline',policy,flutterExecutor);
    assert.equal(pub.exitCode,0);
    const lockBytes=fs.readFileSync(lock);
    assert.deepEqual(lockBytes,fs.readFileSync(path.join(root,'protected','flutter-fixture-expected.lock')));
    const packageConfig=JSON.parse(fs.readFileSync(config,'utf8'));
    assert.equal(packageConfig.configVersion,2);
    assert.ok(packageConfig.packages.some(p=>p.name==='flutter'));
    assert.ok(packageConfig.packages.some(p=>p.name==='dsu_flutter_fixture'));
    const analyze=await executePreparedFlutterProjectProfile('flutter_analyze',policy,flutterExecutor);
    assert.equal(analyze.exitCode,0);assert.match(analyze.stdout,/No issues found!/);
    assert.deepEqual(fs.readFileSync(source),sourceBefore);
    assert.deepEqual(fs.readFileSync(manifest),manifestBefore);
    assert.deepEqual(fs.readFileSync(lock),lockBytes);
    assert.deepEqual(inspectPreparedFlutterSnapshot(offline,process.arch,plan.seal).seal,plan.seal);
    assert.equal(fs.existsSync(path.join(fence,'git-mutation.lock')),false);
    console.log('PHASE4_FLUTTER_REAL_OFFLINE_PUB_ANALYZE PASS',process.arch);
    recordItem('ac_flutter_snapshot','PASS',{flutterVersion:version.flutter,dartSdkVersion:version.dart});
  });
  for(const failedLabel of failures) {
    recordItem('ac_failed_'+failedLabel.toLowerCase(),'FAIL',{label:failedLabel});
  }
  const counts={
    PASS:reportItems.filter(i=>i.status==='PASS').length,
    FAIL:reportItems.filter(i=>i.status==='FAIL').length,
    BLOCKED:reportItems.filter(i=>i.status==='BLOCKED').length
  };
  const overallStatus=counts.FAIL>0?'FAIL':counts.BLOCKED>0?'BLOCKED':'PASS';
  const summary={schemaVersion:1,runId:process.env.DSU_PHASE4_RUN_ID,scope:'appcontainer',acceptanceMode,arch:process.arch,overallStatus,counts,items:reportItems};
  if(process.env.DSU_PHASE4_REPORT_DIR && fs.existsSync(process.env.DSU_PHASE4_REPORT_DIR)) {
    fs.writeFileSync(path.join(process.env.DSU_PHASE4_REPORT_DIR,'appcontainer-acceptance-report.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
  }
  assert.deepEqual(failures,[],'Native fixture failures');
  console.log('OFFLINE_EXECUTOR_INTEGRATION_SUMMARY',JSON.stringify(summary));
  console.log('OFFLINE_EXECUTOR_INTEGRATION',overallStatus,process.arch);
}
main().catch(e=>{console.error(e);process.exitCode=1});
