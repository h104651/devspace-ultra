// Fixed, synthetic SDK/cache boundary probe, never remote-supplied code.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),net=require('node:net');
const [root,portText]=process.argv.slice(2);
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
    PIP_CACHE_DIR:'cache/pip',TEMP:'temp',TMPDIR:'temp',USERPROFILE:'cache/home',HOME:'cache/home'})) equalEnv(key,path.join(root,relative));
  assert.equal(process.env.DSU_SYNTHETIC_PRIVATE_ENV,undefined);
  assert.equal(process.env.NPM_CONFIG_OFFLINE,'true');
  assert.equal(process.env.PIP_NO_INDEX,'1');
  assert.equal(fs.readFileSync(path.join(process.env.ANDROID_HOME,'sentinel.txt'),'utf8'),'sdk-fixture');
  denied('sdk-write',()=>fs.writeFileSync(path.join(process.env.ANDROID_HOME,'sentinel.txt'),'bad'));
  denied('tool-write',()=>fs.writeFileSync(path.join(root,'tools','denied.txt'),'bad'));
  fs.writeFileSync(path.join(process.env.PUB_CACHE,'cache.txt'),'cache-fixture');
  fs.writeFileSync(path.join(process.env.TEMP,'temp.txt'),'temp-fixture');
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
