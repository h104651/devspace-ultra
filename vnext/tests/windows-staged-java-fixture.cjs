// Trusted GitHub-hosted Windows fixture: stage a pinned, real native JDK
// under the existing read-only SDK ACL. No production cache or user config.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const PINNED_VERSION='21.0.11';
function stageJavaFixture(offline) {
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.equal(process.platform,'win32');
  assert.ok(['x64','arm64'].includes(process.arch));
  const canon=p=>fs.realpathSync(p);
  const home=process.env.DSU_FIXTURE_JAVA_HOME;
  assert.ok(home&&path.isAbsolute(home));
  const source=canon(home),destination=canon(path.join(offline,'sdk','java'));
  assert.equal(source.toLowerCase(),path.resolve(home).toLowerCase(),'JDK root reparse denied');
  assert.deepEqual(fs.readdirSync(destination),[],'JDK fixture SDK directory must start empty');
  const machine=process.arch==='arm64'?0xaa64:0x8664;
  function verifyPe(file) {
    const stat=fs.lstatSync(file);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.size>=64&&stat.size<=128*1024*1024);
    const b=fs.readFileSync(file),pe=b.readUInt32LE(0x3c);
    assert.ok(b.readUInt16LE(0)===0x5a4d&&pe<=b.length-6&&b.readUInt32LE(pe)===0x4550);
    assert.equal(b.readUInt16LE(pe+4),machine,'JDK executable/library architecture mismatch');
  }
  for(const relative of ['bin/java.exe','bin/java.dll','bin/server/jvm.dll'])
    verifyPe(path.join(source,...relative.split('/')));
  let count=0,bytes=0;
  function copy(src,dst,depth=0) {
    assert.ok(depth<=24&&++count<=30000,'JDK staging entry bound');
    const info=fs.lstatSync(src);
    assert.ok(!info.isSymbolicLink()&&canon(src).toLowerCase()===path.resolve(src).toLowerCase(),'JDK reparse denied');
    if(info.isDirectory()) {
      fs.mkdirSync(dst);
      for(const name of fs.readdirSync(src)) copy(path.join(src,name),path.join(dst,name),depth+1);
    } else {
      assert.ok(info.isFile(),'Nonregular JDK file denied');
      bytes+=info.size;
      assert.ok(bytes<=512*1024*1024,'JDK staging byte bound');
      fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);
    }
  }
  // The fixed version command only needs the runtime layout, not compiler
  // modules, external toolchains, or Maven/Gradle credentials.
  for(const entry of ['bin','lib','conf','release'])copy(path.join(source,entry),path.join(destination,entry));
  const java=canon(path.join(destination,'bin','java.exe'));
  for(const relative of ['bin/java.exe','bin/java.dll','bin/server/jvm.dll'])
    verifyPe(path.join(destination,...relative.split('/')));
  const release=fs.readFileSync(path.join(destination,'release'),'utf8');
  assert.match(release,/^JAVA_VERSION="21\.0\.11"\r?$/m);
  const temp=path.join(offline,'temp'),profile=path.join(offline,'cache','home');
  // Trusted host relocation proof only. Actual execution and artifact transfer
  // are performed separately by the zero-capability AppContainer Agent.
  const env={SystemRoot:process.env.SystemRoot||process.env.SYSTEMROOT,
    WINDIR:process.env.WINDIR,PATH:path.dirname(java)+';'+path.join(process.env.SystemRoot||process.env.SYSTEMROOT,'System32'),
    JAVA_HOME:destination,HOME:profile,USERPROFILE:profile,APPDATA:profile,LOCALAPPDATA:profile,TEMP:temp,TMP:temp};
  const hostVersion=execFileSync(java,['--version'],{cwd:path.join(offline,'work'),env,encoding:'utf8',timeout:15000,maxBuffer:16384,windowsHide:true});
  const {formatStagedVersionArtifact}=require('../scripts/staged-version-artifact');
  const expected=formatStagedVersionArtifact('java_version',hostVersion);
  assert.equal(expected,'Java '+PINNED_VERSION+'\n');
  console.log('STAGED_REAL_JDK_DISTRIBUTION',process.arch,PINNED_VERSION,count,bytes,crypto.createHash('sha256').update(fs.readFileSync(java)).digest('hex'));
  return {java,toolDirectory:canon(path.dirname(java)),expected,destination};
}
module.exports={stageJavaFixture};
