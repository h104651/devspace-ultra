// Disposable trusted hosted fixture. The actual npm ci executes in AppContainer;
// this host-side preparation only packs a synthetic dependency without scripts
// or network. Never use the developer's cache, npmrc or production credentials.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const { assertAuthorizedAcceptanceEnv } = require('./acceptance-environment.cjs');
function stageNpmCiFixture(workspace,npmSource,offline) {
  assertAuthorizedAcceptanceEnv();
  const source=path.join(workspace,'fixture-dep-source');
  const archives=path.join(workspace,'fixture-deps');
  fs.mkdirSync(source);fs.mkdirSync(archives);
  const name='dsu-phase4-offline-dependency',version='1.0.0';
  const manifest={name,version,main:'index.cjs',scripts:{postinstall:'node forbidden.cjs'}};
  fs.writeFileSync(path.join(source,'package.json'),JSON.stringify(manifest),{flag:'wx'});
  fs.writeFileSync(path.join(source,'index.cjs'),'module.exports = 42;\n',{flag:'wx'});
  fs.writeFileSync(path.join(source,'forbidden.cjs'),"require('node:fs').writeFileSync('lifecycle-ran.txt','forbidden',{flag:'wx'});\n",{flag:'wx'});
  const cache=path.join(offline,'cache','npm');
  const home=path.join(offline,'cache','home');
  const userConfig=path.join(home,'fixture-user-npmrc');
  const globalConfig=path.join(home,'fixture-global-npmrc');
  fs.writeFileSync(userConfig,'',{flag:'wx'});
  fs.writeFileSync(globalConfig,'',{flag:'wx'});
  const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,
    PATH:path.dirname(process.execPath)+';'+path.join(process.env.SystemRoot,'System32'),
    HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,
    TEMP:path.join(offline,'temp'),TMP:path.join(offline,'temp'),NPM_CONFIG_CACHE:cache,
    NPM_CONFIG_USERCONFIG:userConfig,NPM_CONFIG_GLOBALCONFIG:globalConfig,NPM_CONFIG_OFFLINE:'true'};
  execFileSync(process.execPath,[path.join(npmSource,'bin','npm-cli.js'),'pack','--offline','--ignore-scripts','--pack-destination',archives],
    {cwd:source,env,timeout:15000,windowsHide:true,stdio:'pipe'});
  const archive=path.join(archives,name+'-'+version+'.tgz');
  const data=fs.readFileSync(archive);
  assert.ok(data.length>0&&data.length<1024*1024);
  const resolved='file:fixture-deps/'+path.basename(archive);
  const integrity='sha512-'+crypto.createHash('sha512').update(data).digest('base64');
  const manifestPath=path.join(workspace,'package.json');
  const project=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  project.dependencies={[name]:resolved};
  fs.writeFileSync(manifestPath,JSON.stringify(project));
  const lock={name:project.name,version:project.version,lockfileVersion:3,requires:true,packages:{
    '':{name:project.name,version:project.version,dependencies:project.dependencies},
    ['node_modules/'+name]:{version,resolved,integrity,hasInstallScript:true}
  }};
  const lockPath=path.join(workspace,'package-lock.json');
  const lockBytes=Buffer.from(JSON.stringify(lock,null,2)+'\n');
  fs.writeFileSync(lockPath,lockBytes,{flag:'wx'});
  const artifact='node_modules/'+name+'/package.json';
  assert.equal(fs.existsSync(path.join(workspace,'node_modules')),false);
  return {artifact,verify(generated) {
    assert.deepEqual(JSON.parse(generated.toString()),manifest);
    assert.deepEqual(fs.readFileSync(lockPath),lockBytes,'npm ci must not rewrite locked inputs');
    assert.deepEqual(fs.readFileSync(archive),data,'Offline package archive must be unchanged');
    assert.equal(fs.readFileSync(path.join(workspace,'node_modules',name,'index.cjs'),'utf8'),'module.exports = 42;\n');
    assert.equal(fs.existsSync(path.join(workspace,'node_modules',name,'lifecycle-ran.txt')),false,'Dependency lifecycle scripts must remain disabled');
  }};
}
module.exports={stageNpmCiFixture};
