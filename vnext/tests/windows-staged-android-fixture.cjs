// Hosted fixture: copy only the three verified ADB images plus version metadata.
// No ADB server, device access, fastboot, shell, install or emulation.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {VERSION,validatePlatformTools}=require('./android-platform-tools-contract.cjs');
function stageAndroidFixture(offline) {
  assert.equal(process.platform,'win32');assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  const canon=p=>fs.realpathSync(p);
  const source=process.env.DSU_FIXTURE_ANDROID_PLATFORM_TOOLS;
  assert.ok(source&&path.isAbsolute(source));
  assert.equal(canon(source).toLowerCase(),path.resolve(source).toLowerCase());
  function regular(name,max) {
    const file=path.join(source,name),st=fs.lstatSync(file);
    assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.size>0&&st.size<=max);
    assert.equal(canon(file).toLowerCase(),file.toLowerCase());
    return fs.readFileSync(file);
  }
  const props=regular('source.properties',4096);
  const images=Object.fromEntries(['adb.exe','AdbWinApi.dll','AdbWinUsbApi.dll'].map(name=>[name,regular(name,128*1024*1024)]));
  const classification=validatePlatformTools(props.toString('utf8'),images,process.arch);
  if(classification.status!=='native') {
    assert.equal(process.arch,'arm64','Unexpected nonnative package on x64');
    console.log('PHASE4_ADB BLOCKED_ARCHITECTURE_MISMATCH (not PASS)',JSON.stringify(classification));
    return classification;
  }
  const destination=path.join(offline,'sdk','android','platform-tools');
  fs.mkdirSync(destination);
  for(const [name,bytes] of Object.entries({...images,'source.properties':props}))
    fs.writeFileSync(path.join(destination,name),bytes,{flag:'wx'});
  const verify=()=>{
    for(const [name,bytes] of Object.entries({...images,'source.properties':props}))
      assert.deepEqual(fs.readFileSync(path.join(destination,name)),bytes);
  };
  verify();
  console.log('PHASE4_ADB_NATIVE_STAGED',process.arch,VERSION,crypto.createHash('sha256').update(images['adb.exe']).digest('hex'));
  return {...classification,adb:canon(path.join(destination,'adb.exe')),toolDirectory:canon(destination),verify};
}
module.exports={stageAndroidFixture};
