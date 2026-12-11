// Trusted hosted fixture, direct AAPT2/javac/D8/ZIP packaging only.
// Does not claim AGP/Gradle, signing, alignment or install acceptance.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {peArchitecture}=require('./android-platform-tools-contract.cjs');
const {inspectFixtureApk}=require('./android-apk-contract.cjs');
const { assertAuthorizedAcceptanceEnv } = require('./acceptance-environment.cjs');
async function runAndroidApkFixture(root,executor) {
  assertAuthorizedAcceptanceEnv();
  const canon=p=>fs.realpathSync(p),offline=canon(path.join(root,'offline-context'));
  const source=process.env.DSU_FIXTURE_ANDROID_BUILD_SDK;
  assert.ok(source&&path.isAbsolute(source)&&canon(source).toLowerCase()===path.resolve(source).toLowerCase());
  const buildSource=path.join(source,'build-tools','36.0.0'),platformSource=path.join(source,'platforms','android-36');
  const regular=(file,max)=>{
    const s=fs.lstatSync(file);
    assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.size>0&&s.size<=max);
    assert.equal(canon(file).toLowerCase(),file.toLowerCase());
    return fs.readFileSync(file);
  };
  const buildProperties=regular(path.join(buildSource,'source.properties'),4096);
  const platformProperties=regular(path.join(platformSource,'source.properties'),4096);
  assert.match(buildProperties.toString(),/^Pkg\.Revision\s*=\s*36\.0\.0\r?$/m);
  assert.match(platformProperties.toString(),/^AndroidVersion\.ApiLevel\s*=\s*36\r?$/m);
  const aapt=regular(path.join(buildSource,'aapt2.exe'),128*1024*1024);
  const arch=peArchitecture(aapt);
  if(arch!==process.arch) {
    assert.equal(process.arch,'arm64');
    console.log('PHASE4_ANDROID_APK BLOCKED_AAPT2_ARCHITECTURE (not PASS)',arch,process.arch);
    return { status: 'BLOCKED', reason: 'BLOCKED_AAPT2_ARCHITECTURE', aapt2Arch: arch, hostArch: process.arch };
  }
  const sdk=path.join(offline,'sdk','android');
  const tools=path.join(sdk,'build-tools','36.0.0'),platform=path.join(sdk,'platforms','android-36');
  fs.mkdirSync(path.join(tools,'lib'),{recursive:true});fs.mkdirSync(platform,{recursive:true});
  const inputs=[['aapt2.exe',aapt],['source.properties',buildProperties],
    ['lib/d8.jar',regular(path.join(buildSource,'lib','d8.jar'),128*1024*1024)]];
  const seal=new Map();
  function writeSealed(dest,bytes) {
    fs.writeFileSync(dest,bytes,{flag:'wx'});seal.set(dest,crypto.createHash('sha256').update(bytes).digest('hex'));
  }
  for(const [name,bytes] of inputs)writeSealed(path.join(tools,...name.split('/')),bytes);
  writeSealed(path.join(platform,'source.properties'),platformProperties);
  writeSealed(path.join(platform,'android.jar'),regular(path.join(platformSource,'android.jar'),128*1024*1024));
  // Include only native adjacent runtime DLLs needed by aapt2, never other
  // SDK executables. Mismatched DLLs are rejected before process execution.
  for(const name of fs.readdirSync(buildSource).filter(n=>/\.dll$/i.test(n))) {
    const bytes=regular(path.join(buildSource,name),32*1024*1024);
    assert.equal(peArchitecture(bytes),process.arch,'Android tool DLL architecture mismatch');
    writeSealed(path.join(tools,name),bytes);
  }
  const javaBin=canon(path.join(offline,'sdk','java','bin'));
  for(const name of ['java.exe','javac.exe','jar.exe'])
    assert.equal(peArchitecture(regular(path.join(javaBin,name),128*1024*1024)),process.arch);
  const work=path.join(offline,'work','android-apk-fixture');fs.mkdirSync(work);
  for(const rel of ['res/values','classes','dex'])fs.mkdirSync(path.join(work,...rel.split('/')),{recursive:true});
  const sourceFiles={
    'AndroidManifest.xml':'<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="org.devspace.fixture"><application android:label="@string/app_name" android:debuggable="true"><activity android:name=".MainActivity" android:exported="false"/></application></manifest>',
    'res/values/strings.xml':'<resources><string name="app_name">DevSpace Fixture</string></resources>',
    'MainActivity.java':'package org.devspace.fixture; public class MainActivity extends android.app.Activity { public int result() { return 17+25; } }'
  };
  for(const [name,value] of Object.entries(sourceFiles))fs.writeFileSync(path.join(work,...name.split('/')),value,{flag:'wx'});
  const fenceDir=path.join(root,'protected','android-apk-fence');fs.mkdirSync(fenceDir);
  const {acquireDurableStagedFence}=require('../scripts/git-mutation-fence');
  const fence=acquireDurableStagedFence(canon(fenceDir),'android-apk-fixture','toolchain');
  let disposition='release';
  try {
    const apk=path.join(work,'fixture-unsigned.apk'),androidJar=path.join(platform,'android.jar');
    assert.equal(fs.existsSync(apk),false);
    disposition='quarantine';
    // Fixture-only capture: label each native step and retain bounded
    // stdout/stderr on failure. Never reinterpret an unknown error as BLOCKED.
    const originalRun=executor.executeProcessWithoutShell.bind(executor);
    const run=async(label,exe,args)=>{
      const diagnostics=[];let size=0;
      executor.executeProcessWithoutShell=async(executable,argv,cwd,extra,onLog,timeout,signal,stdoutOnly,stagedContext)=>{
        return originalRun(executable,argv,cwd,extra,line=>{
          if(size<8192){const part=String(line).slice(0,8192-size);diagnostics.push(part.split(root).join('<FIXTURE_ROOT>'));size+=part.length;}
          onLog(line);
        },timeout,signal,stdoutOnly,stagedContext);
      };
      console.log('PHASE8_ANDROID_APK_STEP BEGIN',process.arch,label);
      try{
        const result=await executor.runStagedToolchainCandidate(canon(exe),args,canon(work),120000,{root:offline,toolDirectories:[canon(tools),javaBin]});
        assert.equal(result.exitCode,0);assert.equal(result.outputTruncated,false);
        console.log('PHASE8_ANDROID_APK_STEP PASS',process.arch,label);
        return result.stdout;
      }catch(error){
        console.error('PHASE8_ANDROID_APK_STEP FAIL',process.arch,label,error?.code,error?.exitCode,diagnostics.join('\n'));
        throw error;
      }finally{executor.executeProcessWithoutShell=originalRun;}
    };
    const aapt2=path.join(tools,'aapt2.exe');
    await run('aapt2_compile',aapt2,['compile','--dir','res','-o','compiled.zip']);
    await run('aapt2_link',aapt2,['link','-I',androidJar,'--manifest','AndroidManifest.xml','--min-sdk-version','23','--target-sdk-version','36','-o','fixture-unsigned.apk','compiled.zip']);
    await run('javac',path.join(javaBin,'javac.exe'),['--release','8','-classpath',androidJar,'-d','classes','MainActivity.java']);
    const compiled=path.join(work,'classes','org','devspace','fixture','MainActivity.class');
    assert.equal(regular(compiled,65536).readUInt32BE(0),0xcafebabe);
    await run('d8',path.join(javaBin,'java.exe'),['-cp',path.join(tools,'lib','d8.jar'),'com.android.tools.r8.D8','--debug','--min-api','23','--lib',androidJar,'--output','dex',compiled]);
    const dex=regular(path.join(work,'dex','classes.dex'),16*1024*1024);
    assert.match(dex.subarray(0,8).toString('latin1'),/^dex\n0[0-9]{2}\x00$/);
    await run('jar_update',path.join(javaBin,'jar.exe'),['--update','--file','fixture-unsigned.apk','--no-manifest','-C','dex','classes.dex']);
    const badging=await run('aapt2_badging',aapt2,['dump','badging','fixture-unsigned.apk']);
    assert.match(badging,/package: name='org\.devspace\.fixture'/);
    assert.match(badging,/sdkVersion:'23'/);assert.match(badging,/targetSdkVersion:'36'/);
    const bytes=regular(apk,16*1024*1024),receipt=inspectFixtureApk(bytes);
    for(const [file,digest] of seal)assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),digest);
    for(const [name,value] of Object.entries(sourceFiles))assert.equal(fs.readFileSync(path.join(work,...name.split('/')),'utf8'),value);
    // Actual binary copy using existing bounded spool; no large APK limit change.
    const spool=path.join(root,'protected','android-apk-spool');fs.mkdirSync(spool);
    const {publishStagedArtifacts,readPublishedStagedArtifact}=require('../scripts/staged-artifact-spool');
    const exported=publishStagedArtifacts(canon(work),canon(spool),'android-apk-fixture','android_unsigned_fixture',['fixture-unsigned.apk'],['fixture-unsigned.apk']);
    assert.deepEqual(readPublishedStagedArtifact(canon(spool),exported,0),bytes);
    assert.equal(exported.files[0].sha256,receipt.sha256);
    disposition='release';
    console.log('PHASE4_ANDROID_DIRECT_UNSIGNED_APK PASS',process.arch,JSON.stringify(receipt));
    return { status: 'PASS', receipt };
  } finally {await fence.finish(disposition);}
}
module.exports={runAndroidApkFixture};
