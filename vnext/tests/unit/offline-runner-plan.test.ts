import { createStagedGitNetworkBinding } from '../../scripts/staged-git-network-binding';
import { preflightGitPackExpansion } from '../../scripts/git-smart-http';
import { bindStagedGitNetworkBroker } from '../../scripts/native-staged-git-network';
import { gitPacket,parseSmartGitAdvertisement,makePinnedFetchRequest,parsePinnedFetchResponse,makeCasPushRequest,verifyCasPushResponse } from '../../scripts/git-smart-http';
import { publicBrokerIPv4,createPinnedGitHttpsTransport } from '../../scripts/git-https-transport';
import { publishStagedArtifacts, readPublishedStagedArtifact } from '../../scripts/staged-artifact-spool';
import { createStagedGitWriteBinding } from '../../scripts/staged-git-write-binding';
import { selectStagedToolchainProfile, executeStagedToolchainProfile } from '../../scripts/execute-staged-toolchain';
import { stagedVersionArtifactName, formatStagedVersionArtifact } from '../../scripts/staged-version-artifact';
import { collectStagedArtifactManifest, assertStagedArtifactOutputsAbsent } from '../../scripts/staged-artifact-manifest';
import { executeGitNetworkIntent, GitNetworkBroker } from '../../scripts/execute-git-network';
import { authorizeGitNetworkIntent, parseGitNetworkIntent, validateGitNetworkEndpoint } from '../../scripts/plan-git-network';
import { createNativeStagedGitAdapter } from '../../scripts/native-staged-git-adapter';
import { parseGitIndexIntent, runGitIndexMutation } from '../../scripts/execute-git-index-mutations';
import { collectGitBranchSnapshot } from '../../scripts/git-branch-snapshot';
import { withDurableGitFence, acquireDurableStagedFence } from '../../scripts/git-mutation-fence';
import { GitBranchAdapter, runGitBranchMutation } from '../../scripts/execute-git-branch-mutations';
import { parseGitBranchIntent, checkGitBranchPreflight } from '../../scripts/plan-git-branch-mutations';
import * as assert from 'assert';
import { EventEmitter } from 'events';
import { exchangeGitWriteCompletion } from '../../src/local-agent/git-write-completion';
import type { GitWriteCompleteMessage } from '../../src/types/gateway';
import { planOfflineRunners, buildGitReadArgs } from '../../scripts/plan-offline-runners';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { TaskExecutor } from '../../src/local-agent/task-executor';
import { validateGitReadProfile, parseGitReadTask } from '../../src/local-agent/git-read-plan';

export async function runOfflineRunnerPlanTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0, failed = 0;
  const tools = {
    flutter: 'C:\\Stage Tools\\flutter\\bin\\flutter.bat',
    dart: 'C:\\Stage Tools\\flutter\\bin\\dart.bat',
    gradle: 'C:\\Fixture\\android\\gradlew.bat',
    npm: 'C:\\Stage Tools\\node\\npm.cmd',
    node: 'C:\\Stage Tools\\node\\node.exe',
    python: 'C:\\Fixture\\venv\\Scripts\\python.exe',
    java: 'C:\\Stage Tools\\java\\bin\\java.exe',
    adb: 'C:\\Stage Tools\\sdk\\platform-tools\\adb.exe'
  };
  const cases: Array<() => void> = [
    () => {
      const head = 'a'.repeat(40), targetHead = 'b'.repeat(40);
      const create = { projectId: 'fixture', operation: 'git_branch_create', expectedBranch: 'main', expectedHead: head, branch: 'feat/fixture' };
      const snapshot = { currentBranch: 'main', head, clean: true, operationInProgress: false, targetHead: null, targetCheckedOutElsewhere: false };
      assert.deepStrictEqual(checkGitBranchPreflight(create, ['feat/fixture'], snapshot), create);
      const change = { ...create, operation: 'git_switch', expectedTargetHead: targetHead };
      assert.deepStrictEqual(checkGitBranchPreflight(change, ['feat/fixture'], { ...snapshot, targetHead }), change);
      for (const bad of ['main','master','release/v1','--force','feat/../x','feat/x.lock','feat/x@{1}','feat/CON','feat/con','feat/x\\y','feat//x','feat/x y','feat/x;push']) {
        assert.throws(() => parseGitBranchIntent({ ...create, branch: bad }));
      }
      for (const extra of [{ args: ['push'] }, { force: true }, { remote: 'origin' }, { expectedTargetHead: head }, { env: {} }]) {
        assert.throws(() => parseGitBranchIntent({ ...create, ...extra }), /FIELDS/);
      }
      assert.throws(() => parseGitBranchIntent({ ...create, expectedHead: 'HEAD' }), /OBJECT_ID/);
      assert.throws(() => parseGitBranchIntent({ ...create, operation: 'git_switch' }), /FIELDS/);
      assert.throws(() => parseGitBranchIntent({ ...change, expectedTargetHead: 'a'.repeat(64) }), /FORMAT/);
      assert.throws(() => checkGitBranchPreflight(create, [], snapshot), /POLICY/);
      for (const state of [{ clean: false }, { head: targetHead }, { currentBranch: '' }, { operationInProgress: true }, { targetCheckedOutElsewhere: true }, { clean: undefined }]) {
        assert.throws(() => checkGitBranchPreflight(create, ['feat/fixture'], { ...snapshot, ...state }), /STATE/);
      }
      assert.throws(() => checkGitBranchPreflight(create, ['feat/fixture'], { ...snapshot, targetHead }), /TARGET_CONFLICT/);
      assert.throws(() => checkGitBranchPreflight(change, ['feat/fixture'], snapshot), /TARGET_CONFLICT/);
      assert.throws(() => checkGitBranchPreflight(change, ['feat/fixture'], { ...snapshot, targetHead: head }), /TARGET_CONFLICT/);
    },
    () => {
      const p = planOfflineRunners({ tools, profiles:['flutter_analyze','flutter_test','flutter_build_apk_debug','dart_format_check'], workingRelativePath:'app/mobile' });
      assert.deepStrictEqual(p.commands.test.flutter_analyze.args,['analyze','--no-pub']);
      assert.deepStrictEqual(p.commands.build.flutter_build_apk_debug.args,['build','apk','--debug','--no-pub']);
      assert.strictEqual(p.commands.test.dart_format_check.workingRelativePath,'app/mobile');
      assert.strictEqual(p.activationAuthorized,false);
      assert.ok(!('permissions' in p));
    },
    () => {
      const p=planOfflineRunners({tools,profiles:['gradle_test','gradle_assemble_debug','npm_test','npm_build','python_pytest','node_version','java_version','adb_version','dart_analyze','dart_test','python_version']});
      assert.deepStrictEqual(p.commands.test.gradle_test.args,['--offline','--no-daemon','test']);
      assert.deepStrictEqual(p.commands.test.python_pytest.args,['-I','-m','pytest']);
      assert.deepStrictEqual(p.commands.build.npm_build.args,['--offline','--ignore-scripts','run','build']);
      assert.strictEqual(p.selections.length,11);
    },
    () => {
      assert.throws(()=>planOfflineRunners({tools,profiles:['npm_ci_offline']}),/Dependency mutation/);
      const p=planOfflineRunners({tools,profiles:['npm_ci_offline','flutter_pub_get_offline'],allowDependencyMutation:true});
      assert.deepStrictEqual(p.commands.build.npm_ci_offline.args,['ci','--offline','--ignore-scripts','--no-audit','--no-fund']);
      assert.ok(p.selections.every(s=>s.dependencyMutation));
      assert.throws(()=>planOfflineRunners({tools,profiles:['dart_pub_get_offline']}),/Dependency mutation/);
      const dart=planOfflineRunners({tools,profiles:['dart_pub_get_offline','dart_analyze','dart_format_check'],allowDependencyMutation:true,workingRelativePath:'dart-fixture'});
      assert.deepStrictEqual(dart.commands.build.dart_pub_get_offline.args,['pub','get','--offline']);
      assert.strictEqual(dart.commands.build.dart_pub_get_offline.workingRelativePath,'dart-fixture');
      assert.deepStrictEqual(dart.commands.test.dart_analyze.args,['analyze']);
      assert.deepStrictEqual(dart.commands.test.dart_format_check.args,['format','--output=none','--set-exit-if-changed','.']);
      assert.strictEqual(dart.selections[0].dependencyMutation,true);
      assert.strictEqual(dart.activationAuthorized,false);
    },
    () => {
      for(const id of ['__proto__','constructor','git_push','flutter_build_aab','flutter_build_apk_release','adb_shell','pip_install','npm_arbitrary'])
        assert.throws(()=>planOfflineRunners({tools,profiles:[id]}),/Unknown/);
      assert.throws(()=>planOfflineRunners({tools,profiles:['node_version','node_version']}),/duplicate/);
    },
    () => {
      for(const bad of ['node.exe','\\\\server\\share\\node.exe','C:\\a\\..\\node.exe','C:\\a&b\\node.exe','C:\\a\\node.exe:stream','C:\\a\\cmd.exe'])
        assert.throws(()=>planOfflineRunners({tools:{node:bad},profiles:['node_version']}),/explicit local Windows tool path/);
      assert.throws(()=>planOfflineRunners({tools:{},profiles:['node_version']}),/Missing/);
    },
    () => {
      for(const bad of ['../app','app/../x','C:/app','/app','app//x','app\\x','app./x'])
        assert.throws(()=>planOfflineRunners({tools,profiles:['node_version'],workingRelativePath:bad}),/normalized/);
    },
    () => {
      for(const field of ['args','env','command','permissions','hostExecution','windowsAppContainerSid'])
        assert.throws(()=>planOfflineRunners({tools,profiles:['node_version'],[field]:true}),/Unexpected/);
      assert.throws(()=>planOfflineRunners({tools:{...tools,secret:'fixture-only'},profiles:['node_version']}),/Unexpected/);
      assert.throws(()=>planOfflineRunners({tools,profiles:['npm_ci_offline'],allowDependencyMutation:'true'}),/boolean/);
    },
    () => {
      const head='a'.repeat(40), base='b'.repeat(40);
      const gitTools={git:'C:\\Stage Tools\\Git\\cmd\\git.exe'};
      const p=planOfflineRunners({tools:gitTools,profiles:['git_log','git_diff_commits'],
        gitSelections:{git_log:{head,limit:2},git_diff_commits:{base,head}}});
      assert.ok(p.commands.test.git_log.args.includes('--max-count=2'));
      assert.deepStrictEqual(p.commands.test.git_diff_commits.args.slice(-3),[base,head,'--']);
      assert.ok(p.commands.test.git_diff_commits.args.includes('--no-ext-diff'));
      assert.ok(p.commands.test.git_diff_commits.args.includes('--no-textconv'));
      validateGitReadProfile('git_log',p.commands.test.git_log.args);
      assert.deepStrictEqual(parseGitReadTask({projectId:'fixture',operation:'git_log',head,limit:2}).args,p.commands.test.git_log.args);
      assert.deepStrictEqual(parseGitReadTask({projectId:'fixture',operation:'git_diff_commits',head,base}).args,p.commands.test.git_diff_commits.args);
      for(const extra of [{args:['push']},{base},{workingRelativePath:'.'},{env:{}},{command:'git push'}])
        assert.throws(()=>parseGitReadTask({projectId:'fixture',operation:'git_log',head,...extra}),/INVALID_ARGUMENT/);
      assert.throws(()=>parseGitReadTask({projectId:'../other',operation:'git_log',head}),/INVALID_ARGUMENT/);
      assert.throws(()=>parseGitReadTask({projectId:'fixture',operation:'git_log',head:'HEAD'}),/INVALID_ARGUMENT/);
      validateGitReadProfile('git_diff_commits',p.commands.test.git_diff_commits.args);
      for(const changed of [
        ['push','origin','main'],
        [...p.commands.test.git_log.args,'--all'],
        p.commands.test.git_diff_commits.args.filter(arg=>arg!=='--no-ext-diff'),
        p.commands.test.git_log.args.map(arg=>arg==='--no-show-signature'?'--show-signature':arg)
      ]) assert.throws(()=>validateGitReadProfile('git_log',changed),/LOCAL_GIT_PROFILE_DENIED/);
      assert.throws(()=>validateGitReadProfile('git_diff_commits',p.commands.test.git_diff_commits.args.filter(arg=>arg!=='--no-textconv')),/LOCAL_GIT_PROFILE_DENIED/);
      for(const bad of ['HEAD','HEAD~1','--all','a..b','a'.repeat(39),'0'.repeat(40),'@{upstream}'])
        assert.throws(()=>buildGitReadArgs('git_log',{head:bad}),/Full lowercase/);
      assert.throws(()=>buildGitReadArgs('git_log',{head,limit:101}),/limit/);
      assert.throws(()=>buildGitReadArgs('git_diff_commits',{base:'a'.repeat(64),head}),/lengths/);
      assert.throws(()=>buildGitReadArgs('git_diff_commits',{base,head,pathspec:'../secret'}),/Unexpected/);
      assert.throws(()=>planOfflineRunners({tools:gitTools,profiles:['git_log']}),/selection/);
    },
    () => {
      // Real disposable Git repository. The exact generated argument vectors
      // must work without invoking a configured external diff or textconv.
      const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-git-read-'));
      try {
        const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
          GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'};
        // Avoid inherited caller GIT_DIR/worktree/index/config injection.
        for(const key of Object.keys(env)) {
          if(key.startsWith('GIT_')&&!['GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL','GIT_OPTIONAL_LOCKS','GIT_NO_LAZY_FETCH','GIT_TERMINAL_PROMPT'].includes(key)) delete env[key];
        }
        const git=(args:string[])=>execFileSync('git',args,{cwd:dir,env,encoding:'utf8',timeout:10000,maxBuffer:262144});
        git(['init','-q','--object-format=sha1']);
        git(['config','user.name','Synthetic Fixture']);
        git(['config','user.email','fixture@example.invalid']);
        git(['config','commit.gpgsign','false']);
        fs.writeFileSync(path.join(dir,'.gitattributes'),'*.txt diff=fixture\n');
        fs.writeFileSync(path.join(dir,'sample.txt'),'before\n');
        git(['add','.']);git(['commit','-qm','first fixture']);
        const base=git(['rev-parse','HEAD']).trim();
        fs.writeFileSync(path.join(dir,'sample.txt'),'after\n');
        git(['add','sample.txt']);git(['commit','-qm','second fixture']);
        const head=git(['rev-parse','HEAD']).trim();
        // If Git tries either configured program, the command fails instead
        // of silently passing a test with a missing marker.
        git(['config','diff.external','dsu-fixture-must-not-launch']);
        git(['config','diff.fixture.command','dsu-fixture-must-not-launch']);
        git(['config','diff.fixture.textconv','dsu-fixture-must-not-launch']);
        fs.writeFileSync(path.join(dir,'sample.txt'),'UNCOMMITTED_SENTINEL\n');
        fs.writeFileSync(path.join(dir,'untracked.txt'),'UNTRACKED_SENTINEL\n');
        const log=git(buildGitReadArgs('git_log',{head,limit:2}));
        assert.ok(log.includes(head)&&log.includes(base)&&log.includes('second fixture'));
        const diff=git(buildGitReadArgs('git_diff_commits',{base,head}));
        assert.ok(diff.includes('-before')&&diff.includes('+after'));
        assert.ok(!diff.includes('UNCOMMITTED_SENTINEL')&&!diff.includes('UNTRACKED_SENTINEL'));
        assert.strictEqual(git(['rev-parse','HEAD']).trim(),head);
        assert.strictEqual(fs.readFileSync(path.join(dir,'sample.txt'),'utf8'),'UNCOMMITTED_SENTINEL\n');
        assert.strictEqual(git(['diff','--cached','--name-only']),'');
      } finally { fs.rmSync(dir,{recursive:true,force:true}); }
    },
    () => {
      const p=planOfflineRunners({tools,profiles:['node_version']});
      p.commands.test.node_version.args[0]='changed';
      assert.deepStrictEqual(planOfflineRunners({tools,profiles:['node_version']}).commands.test.node_version.args,['--version']);
    }
  ];
  for(const test of cases) {
    try { test(); passed++; }
    catch(err) { failed++; console.error('Offline runner planner regression:',err); }
  }
  try {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-dotnet-root-gate-'));
    const prevDotnetRoot=process.env.DOTNET_ROOT;
    process.env.DOTNET_ROOT=path.join(dir,'synthetic-dotnet-root');
    try {
      const executor=new TaskExecutor({projects:[{projectId:'fixture',root:dir,
        permissions:{read:true,test:true,hostExecution:true},
        commands:{test:{probe:{executable:process.execPath,args:['-e','console.log(JSON.stringify({hasDotnetRoot:Object.prototype.hasOwnProperty.call(process.env,"DOTNET_ROOT")}))'],timeoutMs:10000}}}}]});
      const res=await executor.executeTask({capability:'local:run_tests',payload:{projectId:'fixture',runnerId:'probe'}} as any, ()=>{});
      assert.deepStrictEqual(JSON.parse(res.stdout.trim()),{hasDotnetRoot:false});
      passed++;
    } finally {
      if(prevDotnetRoot===undefined)delete process.env.DOTNET_ROOT;
      else process.env.DOTNET_ROOT=prevDotnetRoot;
      fs.rmSync(dir,{recursive:true,force:true});
    }
  } catch(err) {failed++;console.error('DOTNET_ROOT non-runner isolation regression:',err);}
  try {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-git-gate-'));
    try {
      const executor=new TaskExecutor({projects:[{projectId:'fixture',root:dir,
        permissions:{read:true,test:true,hostExecution:true},
        commands:{test:{git_log:{executable:process.execPath,args:['--version']}}}}]});
      await assert.rejects(()=>executor.executeTask({capability:'local:run_tests',payload:{projectId:'fixture',runnerId:'git_log'}} as any,()=>{}),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
      await assert.rejects(()=>executor.executeTask({capability:'local:git_read',payload:{projectId:'fixture',operation:'git_log',head:'a'.repeat(40)}} as any,()=>{}),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
      passed++;
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  } catch(err) { failed++; console.error('Git offline execution gate regression:',err); }
  try {
    // Real disposable Git fixture: tests the exact candidate argument vectors.
    // This is not a production AppContainer adapter or a durable lease test.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsu-git-branch-'));
    const hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'dsu-empty-hooks-'));
    try {
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null',
        GIT_OPTIONAL_LOCKS:'0', GIT_NO_LAZY_FETCH:'1', GIT_TERMINAL_PROMPT:'0' };
      for (const key of Object.keys(env)) {
        if (key.startsWith('GIT_') && !['GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL','GIT_OPTIONAL_LOCKS','GIT_NO_LAZY_FETCH','GIT_TERMINAL_PROMPT'].includes(key)) delete env[key];
      }
      const git = (args: readonly string[]) => execFileSync('git', [...args], { cwd:dir, env, encoding:'utf8', timeout:10000, maxBuffer:262144 });
      git(['init','-q','-b','main','--object-format=sha1']);
      git(['config','user.name','Synthetic Fixture']);
      git(['config','user.email','fixture@example.invalid']);
      git(['config','commit.gpgsign','false']);
      fs.writeFileSync(path.join(dir,'fixture.txt'),'one\n');
      git(['add','fixture.txt']); git(['commit','-qm','first fixture']);
      const head = git(['rev-parse','HEAD']).trim();
      const create = { projectId:'fixture', operation:'git_branch_create', expectedBranch:'main', expectedHead:head, branch:'feat/fixture' };
      let held = false, quarantined = false, failAfterRun = false, raceBeforeRun = false, runs = 0;
      const adapter: GitBranchAdapter = {
        async acquire(projectId) {
          assert.strictEqual(projectId,'fixture');
          if (held || quarantined) throw new Error('LEASE_BLOCKED');
          held = true;
          return {
            approvedTargets:['feat/fixture','fix/uncertain','fix/race'], emptyHooksDirectory:hooks,
            async snapshot(intent) {
              assert.ok(held);
              return collectGitBranchSnapshot(dir,intent,async args=>git(args));
            },
            async run(args) { assert.ok(held); runs++; if (raceBeforeRun) git(['branch','fix/race']); git(args); if (failAfterRun) throw new Error('SIMULATED_UNCERTAIN_EXIT'); },
            async finish(disposition) { assert.ok(held); held = false; quarantined = disposition === 'quarantine'; }
          };
        }
      };
      // Snapshot reader rejects unsafe config before executing a status query.
      git(['config','filter.fixture.clean','dsu-fixture-must-not-launch']);
      let queries = 0;
      await assert.rejects(()=>collectGitBranchSnapshot(dir,parseGitBranchIntent(create),async args=>{queries++;return git(args);}),/CONFIG_POLICY_DENIED/);
      assert.strictEqual(queries,1);
      git(['config','--remove-section','filter.fixture']);
      fs.writeFileSync(path.join(dir,'.git','MERGE_HEAD'),head+'\n');
      const merging = await collectGitBranchSnapshot(dir,parseGitBranchIntent(create),async args=>git(args));
      assert.strictEqual(merging.operationInProgress,true);
      fs.unlinkSync(path.join(dir,'.git','MERGE_HEAD'));
      fs.mkdirSync(path.join(dir,'.git','worktrees'));
      await assert.rejects(()=>collectGitBranchSnapshot(dir,parseGitBranchIntent(create),async args=>git(args)),/REPOSITORY_DENIED/);
      fs.rmdirSync(path.join(dir,'.git','worktrees'));
      const hardlink=path.join(dir,'linked.txt');
      fs.linkSync(path.join(dir,'fixture.txt'),hardlink);
      await assert.rejects(()=>collectGitBranchSnapshot(dir,parseGitBranchIntent(create),async args=>git(args)),/LINK_DENIED/);
      fs.unlinkSync(hardlink);
      const result = await runGitBranchMutation(create, adapter);
      assert.strictEqual(result.head,head);
      assert.strictEqual(git(['symbolic-ref','--short','HEAD']).trim(),'main');
      assert.strictEqual(git(['rev-parse','refs/heads/feat/fixture']).trim(),head);
      assert.strictEqual(held,false);
      await assert.rejects(()=>runGitBranchMutation(create,adapter),/TARGET_CONFLICT/);
      assert.strictEqual(runs,1);
      // Advance target in a synthetic fixture to prove checkout of a distinct
      // commit and actual file contents, not just a symbolic branch change.
      git(['switch','feat/fixture']);
      fs.writeFileSync(path.join(dir,'fixture.txt'),'two\n');
      git(['add','fixture.txt']); git(['commit','-qm','target fixture']);
      const targetHead = git(['rev-parse','HEAD']).trim();
      assert.notStrictEqual(targetHead,head);
      git(['switch','main']);
      fs.writeFileSync(path.join(dir,'fixture.txt'),'dirty\n');
      const change = { ...create, operation:'git_switch', expectedTargetHead:targetHead };
      await assert.rejects(()=>runGitBranchMutation(change,adapter),/STATE_CONFLICT/);
      assert.strictEqual(runs,1);
      fs.writeFileSync(path.join(dir,'fixture.txt'),'one\n');
      await runGitBranchMutation(change,adapter);
      assert.strictEqual(git(['symbolic-ref','--short','HEAD']).trim(),'feat/fixture');
      assert.strictEqual(runs,2);
      assert.strictEqual(git(['rev-parse','HEAD']).trim(),targetHead);
      assert.strictEqual(fs.readFileSync(path.join(dir,'fixture.txt'),'utf8'),'two\n');
      assert.strictEqual(quarantined,false);
      failAfterRun = true;
      const uncertain = { ...create, expectedBranch:'feat/fixture', expectedHead:targetHead, branch:'fix/uncertain' };
      await assert.rejects(()=>runGitBranchMutation(uncertain,adapter),/SIMULATED_UNCERTAIN_EXIT/);
      assert.strictEqual(quarantined,true);
      assert.strictEqual(git(['rev-parse','refs/heads/fix/uncertain']).trim(),targetHead);
      await assert.rejects(()=>runGitBranchMutation(uncertain,adapter),/LEASE_BLOCKED/);
      assert.strictEqual(runs,3);
      // Explicit fixture-only reconciliation, never an automatic runtime retry.
      quarantined = false; failAfterRun = false; raceBeforeRun = true;
      const race = { ...uncertain, branch:'fix/race' };
      await assert.rejects(()=>runGitBranchMutation(race,adapter));
      assert.strictEqual(quarantined,true);
      assert.strictEqual(git(['rev-parse','refs/heads/fix/race']).trim(),targetHead);
      assert.strictEqual(runs,4);
      passed++;
    } finally { fs.rmSync(dir,{recursive:true,force:true}); fs.rmSync(hooks,{recursive:true,force:true}); }
  } catch(err) { failed++; console.error('Git branch mutation fixture regression:',err); }
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsu-git-fence-'));
    try {
      let finishFails = false, acquires = 0;
      const inner: GitBranchAdapter = {
        async acquire() {
          acquires++;
          return {
            approvedTargets: [], emptyHooksDirectory: dir,
            async snapshot() { throw new Error('unused'); },
            async run() { throw new Error('unused'); },
            async finish() { if (finishFails) throw new Error('INNER_FINISH_FAILED'); }
          };
        }
      };
      const a = withDurableGitFence(dir,inner);
      const b = withDurableGitFence(dir,inner);
      const lease = await a.acquire('first');
      await assert.rejects(()=>b.acquire('alias'),/FENCE_HELD/);
      assert.strictEqual(acquires,1);
      await lease.finish('release');
      await assert.rejects(()=>lease.finish('release'),/LEASE_CLOSED/);
      const next = await b.acquire('alias');
      await next.finish('quarantine');
      await assert.rejects(()=>withDurableGitFence(dir,inner).acquire('first'),/FENCE_HELD/);
      const lock = path.join(dir,'git-mutation.lock');
      assert.ok(fs.existsSync(lock));
      fs.unlinkSync(lock); // fixture-only manual reconciliation
      finishFails = true;
      const bad = await a.acquire('first');
      await assert.rejects(()=>bad.finish('release'),/INNER_FINISH_FAILED/);
      await assert.rejects(()=>b.acquire('alias'),/FENCE_HELD/);
      fs.unlinkSync(lock);
      finishFails = false;
      const owner = await a.acquire('first');
      fs.writeFileSync(lock,'different owner');
      await assert.rejects(()=>owner.finish('release'),/OWNER_UNCERTAIN/);
      assert.strictEqual(fs.readFileSync(lock,'utf8'),'different owner');
      fs.unlinkSync(lock);
      const broken = withDurableGitFence(dir,{async acquire(){throw new Error('INNER_ACQUIRE_FAILED');}});
      await assert.rejects(()=>broken.acquire('first'),/INNER_ACQUIRE_FAILED/);
      await assert.rejects(()=>a.acquire('first'),/FENCE_HELD/);
      passed++;
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
  } catch(err) { failed++; console.error('Git durable fence fixture regression:',err); }
  try {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-index-'));
    const hooks=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-index-hooks-'));
    const locks=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-index-lock-'));
    try {
      const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'};
      for(const key of Object.keys(env)) if(key.startsWith('GIT_')&&!['GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL','GIT_OPTIONAL_LOCKS','GIT_NO_LAZY_FETCH','GIT_TERMINAL_PROMPT'].includes(key)) delete env[key];
      const git=(args:readonly string[])=>execFileSync('git',[...args],{cwd:dir,env,encoding:'utf8',timeout:10000,maxBuffer:262144});
      git(['init','-q','-b','feat/index','--object-format=sha1']);
      git(['config','user.name','Synthetic Fixture']);git(['config','user.email','fixture@example.invalid']);
      git(['config','commit.gpgsign','false']);
      fs.writeFileSync(path.join(dir,'one.txt'),'before\n');
      git(['add','one.txt']);git(['commit','-qm','initial']);
      const head=git(['rev-parse','HEAD']).trim();
      fs.writeFileSync(path.join(dir,'one.txt'),'after\n');
      fs.writeFileSync(path.join(dir,'two.txt'),'unselected\n');
      const sha256=require('crypto').createHash('sha256').update('after\n').digest('hex');
      const inner: GitBranchAdapter={async acquire(projectId){
        assert.strictEqual(projectId,'fixture');
        return {approvedTargets:['feat/index'],emptyHooksDirectory:hooks,indexWorkspace:{root:dir,approvedPaths:['one.txt']},
          async snapshot(intent){return collectGitBranchSnapshot(dir,intent,async args=>git(args));},
          async query(args){return git(args);},async run(args){git(args);},async finish(){}};
      }};
      const adapter=withDurableGitFence(locks,inner);
      const stage={projectId:'fixture',operation:'git_stage',branch:'feat/index',expectedHead:head,files:[{path:'one.txt',sha256}]};
      for(const bad of ['../one.txt','.git/config','C:/one.txt','one.txt:stream','CON.txt','one.txt.','a//b']) assert.throws(()=>parseGitIndexIntent({...stage,files:[{path:bad,sha256}]}));
      assert.throws(()=>parseGitIndexIntent({...stage,files:[{path:'one.txt',sha256},{path:'ONE.TXT',sha256}]}),/DUPLICATE/);
      await assert.rejects(()=>runGitIndexMutation({...stage,files:[{path:'one.txt',sha256:'0'.repeat(64)}]},adapter),/CONTENT_CHANGED/);
      assert.strictEqual(git(['diff','--cached','--name-only']),'');
      const staged=await runGitIndexMutation(stage,adapter);
      assert.strictEqual(git(['diff','--cached','--name-only']).trim(),'one.txt');
      assert.strictEqual(git(['rev-parse','HEAD']).trim(),head);
      await assert.rejects(()=>runGitIndexMutation(stage,adapter),/NOT_EMPTY/);
      const commit={projectId:'fixture',operation:'git_commit',branch:'feat/index',expectedHead:head,paths:['one.txt'],expectedTree:staged.tree,message:'fixture update'};
      const committed=await runGitIndexMutation(commit,adapter);
      assert.strictEqual(git(['rev-parse','HEAD']).trim(),committed.head);
      assert.strictEqual(git(['rev-parse','HEAD^']).trim(),head);
      assert.strictEqual(git(['show','HEAD:one.txt']),'after\n');
      assert.strictEqual(git(['diff','--cached','--name-only']),'');
      assert.strictEqual(fs.readFileSync(path.join(dir,'two.txt'),'utf8'),'unselected\n');
      assert.ok(git(['status','--porcelain']).includes('?? two.txt'));
      await assert.rejects(()=>runGitIndexMutation(commit,adapter),/STATE_CONFLICT/);
      passed++;
    } finally { fs.rmSync(dir,{recursive:true,force:true});fs.rmSync(hooks,{recursive:true,force:true});fs.rmSync(locks,{recursive:true,force:true}); }
  } catch(err) { failed++; console.error('Git index mutation fixture regression:',err); }
  try {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-native-git-gate-'));
    try {
      const executor=new TaskExecutor({projects:[],hostExecutionBlocked:true});
      const policy={projectId:'fixture',root:dir,executable:path.join(dir,'git.exe'),emptyHooksDirectory:dir,protectedFenceDirectory:dir,approvedTargets:[],approvedPaths:[],timeoutMs:1000};
      assert.throws(()=>createNativeStagedGitAdapter(executor,policy),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
      await assert.rejects(()=>executor.runStagedGitCandidate(policy.executable,['status'],dir,1000),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
      passed++;
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  } catch(err) {failed++;console.error('Native staged Git activation gate regression:',err);}
  try {
    const a='a'.repeat(40), b='b'.repeat(40);
    const request={projectId:'fixture',operation:'git_fetch',remoteId:'origin',branch:'feat/network',expectedLocalHead:a,expectedRemoteHead:b};
    const policy={projectId:'fixture',remotes:[{id:'origin',url:'https://example.invalid/team/repo.git',approvedBranches:['feat/network'],operations:['git_fetch','git_pull_ff','git_push'] as const}]};
    const state={currentBranch:'feat/network',localHead:a,remoteHead:b,clean:true,operationInProgress:false,localIsAncestorOfRemote:true,remoteIsAncestorOfLocal:false};
    assert.strictEqual(authorizeGitNetworkIntent(request,policy,state).ref,'refs/heads/feat/network');
    assert.strictEqual(authorizeGitNetworkIntent({...request,operation:'git_pull_ff'},policy,state).endpoint,policy.remotes[0].url);
    await assert.rejects(async()=>authorizeGitNetworkIntent({...request,operation:'git_push'},policy,state),/NOT_FAST_FORWARD/);
    assert.strictEqual(authorizeGitNetworkIntent({...request,operation:'git_push'},policy,{...state,remoteIsAncestorOfLocal:true}).intent.operation,'git_push');
    for(const extra of [{url:'https://evil.invalid/a/b.git'},{credential:'secret'},{force:true},{args:['--force']},{refspec:'+HEAD:main'}]) assert.throws(()=>parseGitNetworkIntent({...request,...extra}),/INTENT_DENIED/);
    for(const endpoint of ['http://example.invalid/team/repo.git','https://user:pass@example.invalid/team/repo.git','https://example.invalid:443/team/repo.git','https://example.invalid/team/repo.git?token=x','https://127.0.0.1/team/repo.git','https://example.invalid/team/../repo.git','https://example.invalid/team/%72epo.git','file:///tmp/repo.git']) assert.throws(()=>validateGitNetworkEndpoint(endpoint),/ENDPOINT_DENIED/);
    assert.throws(()=>authorizeGitNetworkIntent({...request,remoteId:'other'},policy,state),/POLICY_DENIED/);
    assert.throws(()=>authorizeGitNetworkIntent(request,policy,{...state,remoteHead:a}),/STATE_CONFLICT/);
    assert.throws(()=>authorizeGitNetworkIntent({...request,operation:'git_pull_ff'},policy,{...state,clean:false}),/NOT_FAST_FORWARD/);
    passed++;
  } catch(err) {failed++;console.error('Git network policy regression:',err);}
  try {
    // Real disposable bare remote; this fixture models the server CAS using
    // update-ref rather than granting network or force-push permissions.
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-git-network-'));
    try {
      const local=path.join(dir,'local'), remote=path.join(dir,'remote.git'), source=path.join(dir,'source');
      fs.mkdirSync(local);fs.mkdirSync(remote);fs.mkdirSync(source);
      const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'};
      for(const key of Object.keys(env)) if(key.startsWith('GIT_')&&!['GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL','GIT_OPTIONAL_LOCKS','GIT_NO_LAZY_FETCH','GIT_TERMINAL_PROMPT'].includes(key)) delete env[key];
      const git=(cwd:string,args:readonly string[])=>execFileSync('git',[...args],{cwd,env,encoding:'utf8',timeout:10000,maxBuffer:262144});
      const branch='feat/network', ref='refs/heads/'+branch;
      const init=(cwd:string)=>{git(cwd,['init','-q','-b',branch,'--object-format=sha1']);git(cwd,['config','user.name','Fixture']);git(cwd,['config','user.email','fixture@example.invalid']);git(cwd,['config','commit.gpgsign','false']);};
      init(source);git(remote,['init','--bare','-q','--object-format=sha1']);
      fs.writeFileSync(path.join(source,'fixture.txt'),'one\n');git(source,['add','fixture.txt']);git(source,['commit','-qm','one']);
      const a=git(source,['rev-parse','HEAD']).trim();
      git(source,['-c','protocol.file.allow=always','push',remote,ref+':'+ref]);
      init(local);git(local,['-c','protocol.file.allow=always','fetch','--no-tags',remote,ref]);
      git(local,['checkout','-B',branch,'FETCH_HEAD']); // fixture setup only
      fs.writeFileSync(path.join(source,'fixture.txt'),'two\n');git(source,['add','fixture.txt']);git(source,['commit','-qm','two']);
      const b=git(source,['rev-parse','HEAD']).trim();
      git(source,['-c','protocol.file.allow=always','push',remote,ref+':'+ref]);
      const endpoint='https://example.invalid/team/repo.git';
      const policy={projectId:'fixture',remotes:[{id:'origin',url:endpoint,approvedBranches:[branch],operations:['git_fetch','git_pull_ff','git_push'] as const}]};
      let held=false, quarantined=false, calls=0, race=false;
      const ancestor=(cwd:string,old:string,next:string)=>{
        try {git(cwd,['merge-base','--is-ancestor',old,next]);return true;}catch{return false;}
      };
      const broker:GitNetworkBroker={async acquire(id){
        assert.equal(id,'fixture');
        if(held||quarantined) throw new Error('NETWORK_FENCE_HELD');
        held=true;
        return {policy,
          async observe(intent,url,target){assert.equal(url,endpoint);assert.equal(target,ref);
            const localHead=git(local,['rev-parse','HEAD']).trim(), remoteHead=git(remote,['rev-parse',ref]).trim();
            return {currentBranch:git(local,['symbolic-ref','--short','HEAD']).trim(),localHead,remoteHead,
              clean:git(local,['status','--porcelain']).trim()==='',operationInProgress:false,
              localIsAncestorOfRemote:ancestor(local,localHead,remoteHead),remoteIsAncestorOfLocal:ancestor(local,remoteHead,localHead)};
          },
          async fetchPinned(url,target,expected){assert.equal(url,endpoint);assert.equal(target,ref);calls++;
            git(local,['-c','protocol.file.allow=always','fetch','--no-tags','--no-recurse-submodules',remote,ref]);
            assert.equal(git(local,['rev-parse','FETCH_HEAD']).trim(),expected);
          },
          async hasFetchedObject(head){try{git(local,['cat-file','-e',head+'^{commit}']);return true;}catch{return false;}},
          async fastForward(old,next){assert.equal(git(local,['rev-parse','HEAD']).trim(),old);git(local,['merge','--ff-only',next]);},
          async pushFastForwardCas(url,target,expected,next){
            assert.equal(url,endpoint);assert.equal(target,ref);calls++;
            // Transfer objects without moving destination branch, then perform
            // the server-side exact ref CAS. No force-push in this fixture.
            git(remote,['-c','protocol.file.allow=always','fetch','--no-tags',local,ref]);
            assert.equal(git(remote,['rev-parse','FETCH_HEAD']).trim(),next);
            assert.ok(ancestor(remote,expected,next));
            if(race) git(remote,['update-ref',ref,next,expected]);
            git(remote,['update-ref','--no-deref',ref,next,expected]);
          },
          async finish(disposition){assert.ok(held);held=false;quarantined=disposition==='quarantine';}
        };
      }};
      const request={projectId:'fixture',operation:'git_fetch',remoteId:'origin',branch,expectedLocalHead:a,expectedRemoteHead:b};
      await assert.rejects(()=>executeGitNetworkIntent({...request,remoteId:'unapproved'},broker),/POLICY_DENIED/);
      assert.equal(calls,0);
      await executeGitNetworkIntent(request,broker);
      assert.equal(git(local,['rev-parse','HEAD']).trim(),a);
      await executeGitNetworkIntent({...request,operation:'git_pull_ff'},broker);
      assert.equal(git(local,['rev-parse','HEAD']).trim(),b);
      assert.equal(fs.readFileSync(path.join(local,'fixture.txt'),'utf8'),'two\n');
      // Direct pull of a previously unknown remote object must prove ancestry
      // after pinned fetch, not require a separate caller fetch operation.
      fs.writeFileSync(path.join(source,'fixture.txt'),'remote third\n');git(source,['add','fixture.txt']);git(source,['commit','-qm','remote third']);
      const b2=git(source,['rev-parse','HEAD']).trim();
      git(source,['-c','protocol.file.allow=always','push',remote,ref+':'+ref]);
      await executeGitNetworkIntent({...request,operation:'git_pull_ff',expectedLocalHead:b,expectedRemoteHead:b2},broker);
      assert.equal(git(local,['rev-parse','HEAD']).trim(),b2);
      assert.equal(fs.readFileSync(path.join(local,'fixture.txt'),'utf8'),'remote third\n');
      fs.writeFileSync(path.join(local,'fixture.txt'),'three\n');git(local,['add','fixture.txt']);git(local,['commit','-qm','three']);
      const c=git(local,['rev-parse','HEAD']).trim();
      await executeGitNetworkIntent({...request,operation:'git_push',expectedLocalHead:c,expectedRemoteHead:b2},broker);
      assert.equal(git(remote,['rev-parse',ref]).trim(),c);
      fs.writeFileSync(path.join(local,'fixture.txt'),'four\n');git(local,['add','fixture.txt']);git(local,['commit','-qm','four']);
      const d=git(local,['rev-parse','HEAD']).trim();
      race=true;
      await assert.rejects(()=>executeGitNetworkIntent({...request,operation:'git_push',expectedLocalHead:d,expectedRemoteHead:c},broker));
      assert.equal(quarantined,true);
      await assert.rejects(()=>executeGitNetworkIntent({...request,operation:'git_push',expectedLocalHead:d,expectedRemoteHead:c},broker),/FENCE_HELD/);
      passed++;
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  } catch(err) {failed++;console.error('Git network broker fixture regression:',err);}
  try {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-artifact-'));
    try {
      fs.writeFileSync(path.join(root,'result.txt'),'fixture');
      assert.throws(()=>assertStagedArtifactOutputsAbsent(root,['result.txt'],['result.txt']),/OUTPUT_ALREADY_EXISTS/);
      assert.equal(fs.readFileSync(path.join(root,'result.txt'),'utf8'),'fixture');
      assert.doesNotThrow(()=>assertStagedArtifactOutputsAbsent(root,['new/dist/out.txt'],['new/dist/out.txt']));
      assert.throws(()=>assertStagedArtifactOutputsAbsent(root,['result.txt/out'],['result.txt/out']),/PATH_DENIED/);
      assert.throws(()=>assertStagedArtifactOutputsAbsent(root,['../out'],['../out']),/PATH_DENIED/);
      assert.throws(()=>assertStagedArtifactOutputsAbsent(root,['new.txt','NEW.txt'],['new.txt','NEW.txt']),/PATH_DENIED/);
      const m=collectStagedArtifactManifest(root,['result.txt'],['result.txt']);
      assert.equal(m[0].sizeBytes,7);
      assert.equal(m[0].sha256,require('crypto').createHash('sha256').update('fixture').digest('hex'));
      for(const bad of ['../result.txt','result.txt:stream','.git/config','CON.txt']) assert.throws(()=>collectStagedArtifactManifest(root,[bad],[bad]),/PATH_DENIED/);
      assert.throws(()=>collectStagedArtifactManifest(root,['result.txt'],[]),/PATH_DENIED/);
      fs.linkSync(path.join(root,'result.txt'),path.join(root,'alias.txt'));
      assert.throws(()=>collectStagedArtifactManifest(root,['alias.txt'],['alias.txt']),/SIZE_OR_TYPE_DENIED/);
      const held=new TaskExecutor({projects:[],hostExecutionBlocked:true});
      await assert.rejects(()=>held.runStagedToolchainCandidate('node.exe',[],root,1000,{root,toolDirectories:[]}),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
      passed++;
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  } catch(err) {failed++;console.error('Staged artifact policy regression:',err);}
  try {
    const policy={projectId:'fixture',root:'C:\\Stage',protectedFenceDirectory:'C:\\Protected',toolDirectories:['C:\\Stage\\tools'],
      planner:{tools:{node:'C:\\Stage\\tools\\node.exe',npm:'C:\\Stage\\tools\\npm.cmd'},profiles:['node_version','npm_build']},
      approvedArtifacts:{npm_build:['dist/result.txt']}};
    const req={projectId:'fixture',profileId:'node_version'};
    const selected=selectStagedToolchainProfile(req,policy);
    assert.deepStrictEqual(selected.command.args,['--version']);
    assert.strictEqual(selected.chosen.group,'test');
    assert.throws(()=>selectStagedToolchainProfile(req,{...policy,approvedArtifacts:{node_version:['old.txt']}}),/VERSION_ARTIFACT_POLICY_DENIED/);
    assert.deepStrictEqual(selectStagedToolchainProfile({...req,profileId:'npm_build'},policy).artifacts,['dist/result.txt']);
    const pythonPolicy={...policy,planner:{tools:{python:'C:\\Stage\\tools\\python\\python.exe'},profiles:['python_version','python_pytest']},
      approvedArtifacts:{python_version:['python-version.txt'],python_pytest:['pytest-result.json']}};
    const pythonReq={...req,profileId:'python_version'};
    assert.deepStrictEqual(selectStagedToolchainProfile(pythonReq,pythonPolicy).command.args,['--version']);
    assert.deepStrictEqual(selectStagedToolchainProfile(pythonReq,pythonPolicy).artifacts,['python-version.txt']);
    for(const denied of [['stdout.txt'],['../python-version.txt'],['python-version.txt','extra.txt']])
      assert.throws(()=>selectStagedToolchainProfile(pythonReq,{...pythonPolicy,approvedArtifacts:{python_version:denied}}),/VERSION_ARTIFACT_POLICY_DENIED/);
    assert.deepStrictEqual(selectStagedToolchainProfile({...pythonReq,profileId:'python_pytest'},pythonPolicy).command.args,['-I','-m','pytest']);
    const androidPolicy={...policy,planner:{tools:{java:'C:\\Stage\\sdk\\java\\bin\\java.exe',adb:'C:\\Stage\\sdk\\android\\platform-tools\\adb.exe'},profiles:['java_version','adb_version']},
      approvedArtifacts:{java_version:['java-version.txt'],adb_version:['adb-version.txt']}};
    assert.deepStrictEqual(selectStagedToolchainProfile({...req,profileId:'java_version'},androidPolicy).command.args,['--version']);
    assert.deepStrictEqual(selectStagedToolchainProfile({...req,profileId:'adb_version'},androidPolicy).command.args,['version']);
    for(const id of ['java_version','adb_version']) {
      assert.deepStrictEqual(selectStagedToolchainProfile({...req,profileId:id},androidPolicy).artifacts,[stagedVersionArtifactName(id)]);
      for(const denied of [['stdout.txt'],['../version.txt'],[stagedVersionArtifactName(id),'extra.txt']])
        assert.throws(()=>selectStagedToolchainProfile({...req,profileId:id},{...androidPolicy,approvedArtifacts:{[id]:denied}}),/VERSION_ARTIFACT_POLICY_DENIED/);
    }
    const java='openjdk 21.0.12.1 2026-08-18\r\nOpenJDK Runtime Environment (build 21.0.12.1+1)\r\nOpenJDK 64-Bit Server VM (build 21.0.12.1+1, mixed mode)\r\n';
    const adb='Android Debug Bridge version 1.0.41\r\nVersion 35.0.2-12147458\r\nInstalled as C:\\private\\adb.exe\r\nRunning on Windows 10.0.26100\r\n';
    assert.strictEqual(formatStagedVersionArtifact('java_version',java),'Java 21.0.12.1\n');
    assert.strictEqual(formatStagedVersionArtifact('adb_version',adb),'Android Debug Bridge 1.0.41\nVersion 35.0.2-12147458\n');
    assert.strictEqual(formatStagedVersionArtifact('node_version','v22.16.0\r\n'),'v22.16.0\r\n');
    assert.strictEqual(formatStagedVersionArtifact('python_version','Python 3.13.17\r\n'),'Python 3.13.17\r\n');
    assert.strictEqual(stagedVersionArtifactName('constructor'),undefined);
    for(const [id,output] of [['java_version',java+'unexpected'],['adb_version',adb+'secret'],['adb_version',adb.replace('35.0.2','private/path')],['java_version','x'.repeat(4097)],['node_version','v22.16.0\0'],['unknown',java]])
      assert.throws(()=>formatStagedVersionArtifact(id,output),/VERSION_OUTPUT_DENIED/);

    for(const extra of [{args:['-e','bad']},{env:{}},{root:'C:\\Other'},{artifacts:['secret.txt']}])
      assert.throws(()=>selectStagedToolchainProfile({...req,...extra},policy),/INTENT_DENIED/);
    for(const profileId of ['git_log','npm_ci_offline','constructor','unknown'])
      assert.throws(()=>selectStagedToolchainProfile({...req,profileId},policy),/POLICY_DENIED/);
    assert.throws(()=>selectStagedToolchainProfile({...req,projectId:'other'},policy),/POLICY_DENIED/);
    await assert.rejects(()=>executeStagedToolchainProfile(req,policy,new TaskExecutor({projects:[],hostExecutionBlocked:true})),/LOCAL_EXECUTION_RUNTIME_BLOCKED/);
    passed++;
  } catch(err) {failed++;console.error('Staged fixed profile dispatch regression:',err);}
  try {
    const payload={projectId:'fixture',operation:'git_branch_create',expectedBranch:'main',expectedHead:'a'.repeat(40),branch:'feat/fixture'};
    const task={backend:'local',capability:'local:git_write',requiredScope:'local:git:write',payload} as any;
    const unbound=new TaskExecutor({projects:[]});
    await assert.rejects(()=>unbound.executeTask(task,()=>{}),/LOCAL_GIT_ACTIVATION_HELD/);
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-writer-binding-'));
    try {
      const binding=createStagedGitWriteBinding({projectId:'fixture',root,executable:path.join(root,'git.exe'),
        emptyHooksDirectory:root,protectedFenceDirectory:root,approvedTargets:['feat/fixture'],approvedPaths:[],timeoutMs:1000});
      const held=new TaskExecutor({projects:[],hostExecutionBlocked:true,stagedGitWriteBinding:binding});
      await assert.rejects(()=>held.executeTask(task,()=>{}),/LOCAL_GIT_ACTIVATION_HELD/);
      await assert.rejects(()=>held.executeTask({...task,capability:'local:write_file'},()=>{}),/LOCAL_STAGED_GIT_EXCLUSIVE/);
      await assert.rejects(()=>binding.execute(held,{...payload,operation:'git_push'}),/INTENT_DENIED/);
      await assert.rejects(()=>binding.execute(held,{...payload,projectId:'other'}),/POLICY_DENIED/);
      await assert.rejects(()=>binding.execute(held,{...payload,extraArgs:['--force']}),/FIELDS/);
      passed++;
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  } catch(err) {failed++;console.error('Dedicated Git write dispatch regression:',err);}
  try {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-shared-writer-fence-'));
    try {
      let entered=0;
      const git=withDurableGitFence(root,{async acquire(){entered++;throw new Error('UNEXPECTED_INNER');}});
      const toolchain=acquireDurableStagedFence(root,'fixture','toolchain');
      await assert.rejects(()=>git.acquire('alias'),/FENCE_HELD/);
      assert.equal(entered,0);
      await toolchain.finish('release');
      const second=acquireDurableStagedFence(root,'alias','git');
      assert.throws(()=>acquireDurableStagedFence(root,'fixture','toolchain'),/FENCE_HELD/);
      await second.finish('quarantine');
      assert.throws(()=>acquireDurableStagedFence(root,'fixture','toolchain'),/FENCE_HELD/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(root,'git-mutation.lock'),'utf8')).kind,'git');
      passed++;
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  } catch(err) {failed++;console.error('Shared staged writer fence regression:',err);}
  try {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-artifact-spool-'));
    try {
      const work=path.join(root,'work'),spool=path.join(root,'spool');
      fs.mkdirSync(work);fs.mkdirSync(spool);
      fs.writeFileSync(path.join(work,'result.bin'),Buffer.from([0,1,2,255]));
      assert.throws(()=>publishStagedArtifacts(work,work,'fixture','node_version',['result.bin'],['result.bin']),/ROOT_DENIED/);
      assert.throws(()=>publishStagedArtifacts(work,spool,'fixture','node_version',['result.bin'],[]),/PATH_DENIED/);
      const receipt=publishStagedArtifacts(work,spool,'fixture','node_version',['result.bin'],['result.bin']);
      fs.writeFileSync(path.join(work,'result.bin'),'changed after publication');
      assert.deepStrictEqual(readPublishedStagedArtifact(spool,receipt,0),Buffer.from([0,1,2,255]));
      assert.throws(()=>readPublishedStagedArtifact(spool,{...receipt,projectId:'other'},0),/RECEIPT_MISMATCH/);
      assert.throws(()=>readPublishedStagedArtifact(spool,receipt,1),/RECEIPT_DENIED/);
      fs.writeFileSync(path.join(spool,receipt.batchId,'blob-00'),'tampered');
      assert.throws(()=>readPublishedStagedArtifact(spool,receipt,0),/COPY_MISMATCH/);
      passed++;
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  } catch(err) {failed++;console.error('Staged artifact spool regression:',err);}
  try {
    for(const bad of ['127.0.0.1','10.1.2.3','100.64.1.2','169.254.169.254','172.16.0.1','192.168.0.1',
      '192.0.2.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','255.255.255.255','::1','::ffff:8.8.8.8'])
      assert.equal(publicBrokerIPv4(bad),false,bad);
    assert.equal(publicBrokerIPv4('8.8.8.8'),true);
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-smart-git-'));
    try {
      const work=path.join(root,'work'),remote=path.join(root,'remote.git');
      fs.mkdirSync(work);
      const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'};
      for(const key of Object.keys(env))if(key.startsWith('GIT_')&&!['GIT_CONFIG_NOSYSTEM','GIT_CONFIG_GLOBAL','GIT_TERMINAL_PROMPT'].includes(key))delete env[key];
      const git=(args:string[],cwd=work,input?:Buffer)=>execFileSync('git',args,{cwd,env,input,timeout:15000,maxBuffer:32*1024*1024});
      git(['init','-q','-b','feat/fixture','--object-format=sha1','--template=']);
      git(['config','user.name','Fixture']);git(['config','user.email','fixture@example.invalid']);
      git(['config','commit.gpgsign','false']);
      fs.writeFileSync(path.join(work,'result.txt'),'first\n');git(['add','result.txt']);git(['commit','-qm','first']);
      const old=git(['rev-parse','HEAD']).toString().trim(),ref='refs/heads/feat/fixture';
      git(['init','--bare','-q','--object-format=sha1','--template=',remote],root);
      git(['-c','protocol.file.allow=always','push',remote,ref+':'+ref]);
      fs.writeFileSync(path.join(work,'result.txt'),'second\n');git(['add','result.txt']);git(['commit','-qm','second']);
      const next=git(['rev-parse','HEAD']).toString().trim();
      const adv=(service:'git-upload-pack'|'git-receive-pack')=>Buffer.concat([
        gitPacket('# service='+service+'\n'),Buffer.from('0000'),git([service.slice(4),'--stateless-rpc','--advertise-refs',remote],root)
      ]);
      assert.equal(parseSmartGitAdvertisement(adv('git-upload-pack'),'git-upload-pack',ref).head,old);
      // A separately initialized consumer contains only the old head.
      const consumer=path.join(root,'consumer'),locks=path.join(root,'locks'),hooks=path.join(root,'hooks');
      fs.mkdirSync(consumer);fs.mkdirSync(locks);fs.mkdirSync(hooks);
      git(['init','-q','-b','feat/fixture','--object-format=sha1','--template='],consumer);
      git(['config','user.name','Fixture'],consumer);git(['config','user.email','fixture@example.invalid'],consumer);
      git(['-c','protocol.file.allow=always','fetch','--no-tags',remote,ref],consumer);
      git(['reset','--hard','FETCH_HEAD'],consumer);
      assert.equal(git(['rev-parse','HEAD'],consumer).toString().trim(),old);
      const downloaded=parsePinnedFetchResponse(git(['upload-pack','--stateless-rpc',remote],root,makePinnedFetchRequest(old)));
      assert.equal(downloaded.toString('ascii',0,4),'PACK');
      preflightGitPackExpansion(downloaded);
      const signedPack=(entries:Buffer,count=1)=>{
        const header=Buffer.alloc(12);header.write('PACK');header.writeUInt32BE(2,4);header.writeUInt32BE(count,8);
        const bytes=Buffer.concat([header,entries]);
        return Buffer.concat([bytes,require('crypto').createHash('sha1').update(bytes).digest()]);
      };
      const deflate=(bytes:Buffer):Buffer=>require('zlib').deflateSync(bytes);
      preflightGitPackExpansion(signedPack(Buffer.concat([Buffer.from([0x30]),deflate(Buffer.alloc(0))])));
      assert.throws(()=>preflightGitPackExpansion(signedPack(Buffer.from([0xb0,0x80,0x80,0x80,0x01]))),/EXPANSION_LIMIT/);
      assert.throws(()=>preflightGitPackExpansion(signedPack(Buffer.alloc(0),10001)),/EXPANSION_LIMIT/);
      assert.throws(()=>preflightGitPackExpansion(signedPack(Buffer.concat([Buffer.from([0x31]),deflate(Buffer.from('two'))]))),/ENCODING_DENIED/);
      assert.throws(()=>preflightGitPackExpansion(signedPack(Buffer.concat([Buffer.from([0x76]),Buffer.alloc(20,1),deflate(Buffer.from([1,0x81,0x80,0x80,0x08,0]))]))),/EXPANSION_LIMIT/);
      assert.throws(()=>preflightGitPackExpansion(signedPack(Buffer.concat([Buffer.from([0x30]),deflate(Buffer.alloc(0)),Buffer.from([0])]))),/ENCODING_DENIED/);
      const corrupted=Buffer.from(downloaded);corrupted[corrupted.length-1]^=1;
      assert.throws(()=>parsePinnedFetchResponse(Buffer.concat([gitPacket('NAK\n'),corrupted])),/CHECKSUM/);
      assert.equal(parseSmartGitAdvertisement(adv('git-receive-pack'),'git-receive-pack',ref).head,old);
      const pack=git(['pack-objects','--stdout','--revs'],work,Buffer.from(next+'\n^'+old+'\n'));
      const push=makeCasPushRequest(ref,old,next,pack);
      verifyCasPushResponse(git(['receive-pack','--stateless-rpc',remote],root,push),ref);
      assert.equal(git(['--git-dir='+remote,'rev-parse',ref],root).toString().trim(),next);
      let replay:Buffer;
      try {replay=git(['receive-pack','--stateless-rpc',remote],root,push);}
      catch(error:any) {replay=Buffer.from(error.stdout||'');}
      assert.throws(()=>verifyCasPushResponse(replay,ref),/GIT_HTTP_PUSH_/);
      assert.equal(git(['--git-dir='+remote,'rev-parse',ref],root).toString().trim(),next);
      const intent={projectId:'fixture',operation:'git_fetch',remoteId:'origin',branch:'feat/fixture',expectedLocalHead:next,expectedRemoteHead:old};
      const policy={projectId:'fixture',remotes:[{id:'origin',url:'https://git.example.com/org/repo.git',approvedBranches:['feat/fixture'],operations:['git_fetch' as const]}]};
      let credentialRequests=0;
      const credentials={async getCredential(){credentialRequests++;throw new Error('not connected');}};
      assert.throws(()=>createPinnedGitHttpsTransport({...intent,remoteId:'other'},policy,credentials),/POLICY_DENIED/);
      const transport=createPinnedGitHttpsTransport(intent,policy,credentials);
      await assert.rejects(()=>transport.pushCas(pack),/OPERATION_DENIED/);
      assert.equal(credentialRequests,0);
      assert.equal(transport.endpoint,'https://git.example.com/org/repo.git');
      const abort=new AbortController();abort.abort();
      const cancelled=createPinnedGitHttpsTransport(intent,policy,credentials,abort.signal);
      await assert.rejects(()=>cancelled.observe(),/CANCELLED/);
      assert.equal(credentialRequests,0);
      const during=new AbortController();
      const waiting=createPinnedGitHttpsTransport(intent,policy,{async getCredential(){during.abort();return new Promise(()=>{});}},during.signal);
      await assert.rejects(()=>waiting.observe(),/CANCELLED/);
      let acquired=0;
      await assert.rejects(()=>executeGitNetworkIntent(intent,{async acquire(){acquired++;throw new Error('unexpected');}},abort.signal),/CANCELLED/);
      assert.equal(acquired,0);
      const staged={projectId:'fixture',root:work,executable:path.join(root,'git.exe'),emptyHooksDirectory:root,
        protectedFenceDirectory:root,approvedTargets:['feat/fixture'],approvedPaths:[],timeoutMs:1000};
      const networkBinding=createStagedGitNetworkBinding(staged,policy,credentials);
      const task={backend:'local',capability:'local:git_network',requiredScope:'local:git:network',payload:intent} as any;
      await assert.rejects(()=>new TaskExecutor({projects:[]}).executeTask(task,()=>{}),/ACTIVATION_HELD/);
      const heldNetwork=new TaskExecutor({projects:[],hostExecutionBlocked:true,stagedGitNetworkBinding:networkBinding});
      await assert.rejects(()=>heldNetwork.executeTask(task,()=>{}),/ACTIVATION_HELD/);
      await assert.rejects(()=>heldNetwork.executeTask({...task,capability:'local:git_write'},()=>{}),/EXCLUSIVE/);
      await assert.rejects(()=>networkBinding.execute(heldNetwork,intent,abort.signal),/CANCELLED/);
      await assert.rejects(()=>networkBinding.execute(heldNetwork,{...intent,credential:'secret'}),/INTENT_DENIED/);
      assert.throws(()=>new TaskExecutor({projects:[],stagedGitNetworkBinding:networkBinding,stagedGitWriteBinding:createStagedGitWriteBinding(staged)}),/BINDING_CONFLICT/);
      assert.throws(()=>createStagedGitNetworkBinding(staged,{...policy,projectId:'other'},credentials),/POLICY_DENIED/);
      const fullPolicy={projectId:'fixture',remotes:[{id:'origin',url:transport.endpoint,approvedBranches:['feat/fixture'],
        operations:['git_fetch','git_pull_ff','git_push'] as const}]};
      const localAdapter=(workspace:string)=>withDurableGitFence(locks,{async acquire(){
        return {approvedTargets:['feat/fixture'],emptyHooksDirectory:hooks,indexWorkspace:{root:workspace,approvedPaths:[]},
          async snapshot(){throw new Error('not used');},async query(args){return git([...args],workspace).toString('utf8');},
          async run(args){git([...args],workspace);},async finish(){}};
      }});
      const fixtureTransport=(request:ReturnType<typeof parseGitNetworkIntent>)=>{
        const base=createPinnedGitHttpsTransport(request,fullPolicy,credentials);
        return Object.freeze({...base,
          async observe(){return git(['--git-dir='+remote,'rev-parse',ref],root).toString().trim();},
          async fetchPinned(){return parsePinnedFetchResponse(git(['upload-pack','--stateless-rpc',remote],root,makePinnedFetchRequest(request.expectedRemoteHead)));},
          async pushCas(bytes:Buffer){verifyCasPushResponse(git(['receive-pack','--stateless-rpc',remote],root,
            makeCasPushRequest(ref,request.expectedRemoteHead,request.expectedLocalHead,bytes)),ref);}
        });
      };
      const pull=parseGitNetworkIntent({...intent,operation:'git_pull_ff',expectedLocalHead:old,expectedRemoteHead:next});
      let invalidDisposition:string|undefined;
      const invalidAdapter={async acquire(){
        return {approvedTargets:['feat/fixture'],emptyHooksDirectory:hooks,indexWorkspace:{root:path.join(root,'missing'),approvedPaths:[]},
          async snapshot(){throw new Error('not used');},async query(){throw new Error('not used');},
          async run(){throw new Error('not used');},async finish(disposition:'release'|'quarantine'){invalidDisposition=disposition;}};
      }};
      await assert.rejects(()=>bindStagedGitNetworkBroker(pull,fullPolicy,invalidAdapter,fixtureTransport(pull)).acquire('fixture'));
      assert.equal(invalidDisposition,'quarantine');
      const pulled=await executeGitNetworkIntent(pull,bindStagedGitNetworkBroker(pull,fullPolicy,localAdapter(consumer),fixtureTransport(pull)));
      assert.equal(pulled.localHead,next);
      assert.equal(git(['rev-parse','HEAD'],consumer).toString().trim(),next);
      assert.equal(fs.readFileSync(path.join(consumer,'result.txt'),'utf8'),'second\n');
      fs.writeFileSync(path.join(consumer,'result.txt'),'third\n');
      git(['add','result.txt'],consumer);git(['commit','-qm','third'],consumer);
      const third=git(['rev-parse','HEAD'],consumer).toString().trim();
      const pushing=parseGitNetworkIntent({...intent,operation:'git_push',expectedLocalHead:third,expectedRemoteHead:next});
      const pushed=await executeGitNetworkIntent(pushing,bindStagedGitNetworkBroker(pushing,fullPolicy,localAdapter(consumer),fixtureTransport(pushing)));
      assert.equal(pushed.remoteHead,third);
      assert.equal(git(['--git-dir='+remote,'rev-parse',ref],root).toString().trim(),third);
      assert.equal(fs.existsSync(path.join(locks,'git-mutation.lock')),false);
      assert.equal(credentialRequests,0);
      passed++;
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  } catch(err) {failed++;console.error('Smart HTTP pinned Git protocol regression:',err);}
  try {
    const request:GitWriteCompleteMessage={type:'GIT_WRITE_COMPLETE',messageId:'complete-1',taskId:'task-1',attemptId:'attempt-1',result:{operation:'git_branch_create',branch:'feat/fixture',head:'a'.repeat(40),projectId:'fixture'}};
    const ack={type:'GIT_WRITE_ACK',messageId:request.messageId,taskId:request.taskId,attemptId:request.attemptId,ok:true};
    class SocketFixture extends EventEmitter {
      sent:string[]=[];
      constructor(private readonly respond:(socket:SocketFixture,count:number)=>void){super();}
      send(value:string){this.sent.push(value);this.respond(this,this.sent.length);}
      reply(value:any){this.emit('message',Buffer.from(JSON.stringify(value)));}
    }
    // First ACK is lost, second is a stale attempt, third acknowledges the
    // original immutable request. This must not launch another Git mutation.
    const retry=new SocketFixture((socket,count)=>{
      if(count===2)socket.reply({...ack,attemptId:'stale'});
      if(count===3)socket.reply(ack);
    });
    await exchangeGitWriteCompletion(retry as any,request,()=>true,10);
    assert.equal(retry.sent.length,3);
    assert.ok(retry.sent.every(value=>value===JSON.stringify(request)));
    assert.equal(retry.listenerCount('message'),0);assert.equal(retry.listenerCount('close'),0);
    const lost=new SocketFixture(()=>{});
    await assert.rejects(()=>exchangeGitWriteCompletion(lost as any,request,()=>true,10),/GIT_WRITE_ACK_UNCERTAIN/);
    assert.equal(lost.sent.length,3);
    assert.equal(lost.listenerCount('message'),0);assert.equal(lost.listenerCount('close'),0);
    const closed=new SocketFixture(socket=>socket.emit('close'));
    await assert.rejects(()=>exchangeGitWriteCompletion(closed as any,request,()=>true,10),/GIT_WRITE_ACK_UNCERTAIN/);
    assert.equal(closed.sent.length,1);
    const denied=new SocketFixture(socket=>socket.reply({...ack,ok:false}));
    await assert.rejects(()=>exchangeGitWriteCompletion(denied as any,request,()=>true,10),/GIT_WRITE_ACK_DENIED/);
    assert.equal(denied.sent.length,1);
    let allowed=true;
    const revoked=new SocketFixture(socket=>{allowed=false;socket.reply(ack);});
    await assert.rejects(()=>exchangeGitWriteCompletion(revoked as any,request,()=>allowed,10),/GIT_WRITE_ACK_DENIED/);
    assert.equal(revoked.sent.length,1);
    console.log('STAGED_GIT_WRITE_ACK_RETRY_AND_FENCE PASS');
    passed++;
  } catch(err){failed++;console.error('Git write completion ACK regression:',err);}
  return {passed,failed};
}
