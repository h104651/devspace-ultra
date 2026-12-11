// Fixed, synthetic SDK/cache boundary probe, never remote-supplied code.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),net=require('node:net');
const [root,portText,packageName]=process.argv.slice(2);
assert.match(packageName,/^DevSpace\.(?:CI|Local)\.[a-f0-9]{32}$/);
const checks=[];
function equalEnv(key,expected) {
  // Windows path names are case-insensitive. Compare normalized paths without
  // weakening the required exact staged directory relationship.
  assert.ok(process.env[key],key+' missing');
  assert.equal(path.normalize(process.env[key]).toLowerCase(),path.normalize(expected).toLowerCase(),key);
  checks.push(key);
}
function denied(label,fn) {
  let err;try{fn();}catch(error){err=error;}
  assert.ok(err&&['EACCES','EPERM'].includes(err.code),label+' expected access denial');
  checks.push(label);
}
(async()=>{
  for(const [key,relative] of Object.entries({ANDROID_HOME:'sdk/android',ANDROID_SDK_ROOT:'sdk/android',JAVA_HOME:'sdk/java',
    FLUTTER_ROOT:'sdk/flutter',PUB_CACHE:'cache/pub',GRADLE_USER_HOME:'cache/gradle',NPM_CONFIG_CACHE:'cache/npm',
    PIP_CACHE_DIR:'cache/pip',USERPROFILE:'cache/home',HOME:'cache/home'})) equalEnv(key,path.join(root,relative));
  const allowedTemps=[path.join(root,'temp'),path.join(root,'cache','home','Packages',packageName,'AC','Temp')];
  const normal=value=>path.normalize(value).toLowerCase();
  const effective=[];
  for(const key of ['TEMP','TMP','TMPDIR']) {
    const value=process.env[key];
    assert.ok(value&&path.isAbsolute(value)&&allowedTemps.some(dir=>normal(dir)===normal(value)),key+' outside exact private temp roots');
    assert.ok(fs.lstatSync(value).isDirectory()&&!fs.lstatSync(value).isSymbolicLink(),key+' invalid temp directory');
    effective.push({key,path:value});
    checks.push(key+'-confined');
  }
  assert.equal(process.env.DSU_SYNTHETIC_PRIVATE_ENV,undefined);
  assert.equal(process.env.DOTNET_ROOT,undefined,'host DOTNET_ROOT must not leak into AppContainer child');
  assert.equal(process.env.NODE_OPTIONS,undefined,'npm loader options must not leak to unrelated staged profiles');
  assert.equal(process.env.NPM_CONFIG_OFFLINE,'true');
  assert.equal(process.env.PIP_NO_INDEX,'1');
  assert.equal(fs.readFileSync(path.join(process.env.ANDROID_HOME,'sentinel.txt'),'utf8'),'sdk-fixture');
  denied('sdk-write',()=>fs.writeFileSync(path.join(process.env.ANDROID_HOME,'sentinel.txt'),'bad'));
  denied('tool-write',()=>fs.writeFileSync(path.join(root,'tools','denied.txt'),'bad'));
  // Flutter needs writable startup/cache locks, but the snapshot, stamp,
  // containing directory and all tool files must remain non-writable.
  // This synthetic layout is separate from FLUTTER_ROOT and is not an SDK.
  const lockRoot=path.join(root,'sdk','flutter-lock-probe','bin','cache');
  for(const name of ['flutter.bat.lock','lockfile']) {
    const file=path.join(lockRoot,name);
    assert.ok(fs.lstatSync(file).isFile()&&!fs.lstatSync(file).isSymbolicLink());
    fs.writeFileSync(file,'lock-probe-'+name,{flag:'w'});
    assert.equal(fs.readFileSync(file,'utf8'),'lock-probe-'+name);
    denied('lock-delete-'+name,()=>fs.unlinkSync(file));
    denied('lock-rename-'+name,()=>fs.renameSync(file,path.join(lockRoot,name+'.moved')));
  }
  assert.equal(fs.readFileSync(path.join(lockRoot,'flutter_tools.snapshot'),'utf8'),'protected-snapshot-fixture');
  assert.equal(fs.readFileSync(path.join(lockRoot,'engine.stamp'),'utf8'),'protected-engine-stamp-fixture');
  denied('flutter-snapshot-write',()=>fs.writeFileSync(path.join(lockRoot,'flutter_tools.snapshot'),'bad'));
  denied('flutter-stamp-write',()=>fs.writeFileSync(path.join(lockRoot,'engine.stamp'),'bad'));
  denied('flutter-cache-create',()=>fs.writeFileSync(path.join(lockRoot,'unapproved.txt'),'bad',{flag:'wx'}));
  checks.push('flutter-exact-lock-files');
  fs.writeFileSync(path.join(process.env.PUB_CACHE,'cache.txt'),'cache-fixture');
  for(const {key,path:dir} of effective) {
    const file=path.join(dir,'temp-'+key+'.txt');
    fs.writeFileSync(file,'temp-fixture');
    assert.equal(fs.readFileSync(file,'utf8'),'temp-fixture');
  }
  fs.writeFileSync(path.join(process.cwd(),'temp-proof.json'),JSON.stringify(effective));
  fs.writeFileSync(path.join(process.cwd(),'result.txt'),'artifact-fixture');
  checks.push('cache-temp-artifact');
  await new Promise((resolve,reject)=>{
    const socket=net.createConnection({host:'127.0.0.1',port:Number(portText)});
    socket.once('connect',()=>{socket.destroy();reject(new Error('Unexpected loopback connection'));});
    socket.once('error',()=>{socket.destroy();resolve();});
    socket.setTimeout(2000,()=>{socket.destroy();resolve();});
  });
  checks.push('loopback-denied');
  console.log('STAGED_TOOLCHAIN_ENV PASS',JSON.stringify(checks));
})().catch(error=>{
  console.error('Synthetic staged toolchain probe failed after',JSON.stringify(checks),error.code||'ASSERTION',error.message);
  process.exitCode=1;
});
