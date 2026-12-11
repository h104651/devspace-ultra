// Standalone pure contract tests. Synthetic PE bytes are NOT native runtime proof.
// Run using the existing vnext ts-node registration.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {FLUTTER_SNAPSHOT_PIN:P,inspectPreparedFlutterSnapshot:inspect,normalizeFlutterVersion:normalize,assertNativeFlutterPe:peCheck}=require('../../scripts/flutter-snapshot-contract');
let passed=0;
const run=(name,fn)=>{fn();passed++;console.log('PASS',name)};
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dsu-flutter-contract-')));
const sdk=path.join(root,'sdk','flutter');
const write=(relative,data)=>{const file=path.join(sdk,...relative.split('/'));fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,data);return file};
const pe=arch=>{const b=Buffer.alloc(96);b.writeUInt16LE(0x5a4d,0);b.writeUInt32LE(64,0x3c);b.writeUInt32LE(0x4550,64);b.writeUInt16LE(arch==='arm64'?0xaa64:0x8664,68);return b};
const config={configVersion:2,packages:[{name:'flutter_tools',rootUri:'../',packageUri:'lib/'}]};
const version={frameworkVersion:P.flutter,flutterVersion:P.flutter,dartSdkVersion:P.dart,frameworkRevision:P.framework,
  engineRevision:P.engine,channel:'stable',flutterRoot:sdk,repositoryUrl:'https://example.invalid/private'};
try {
  fs.mkdirSync(path.join(sdk,'tool-pub-cache'),{recursive:true});
  fs.mkdirSync(path.join(sdk,'packages','flutter_tools','lib'),{recursive:true});
  const dart=write('bin/cache/dart-sdk/bin/dart.exe',pe('arm64'));
  const snap=write('bin/cache/flutter_tools.snapshot','synthetic snapshot');
  const cfg=write('packages/flutter_tools/.dart_tool/package_config.json',JSON.stringify(config));
  const stamp=write('bin/cache/engine.stamp',P.engine+'\n');
  write('bin/cache/engine-dart-sdk.stamp',P.engine+'\n');
  write('bin/internal/engine.version',P.engine+'\n');
  write('bin/cache/dart-sdk/version',P.dart+'\n');
  write('bin/cache/flutter.version.json',JSON.stringify(version));
  const plan=inspect(root,'arm64');
  run('fixed direct snapshot vector and protected seal',()=>{
    assert.equal(plan.executable,dart);
    assert.deepEqual(plan.args,[ '--packages='+cfg,snap,'--no-version-check','--suppress-analytics','--version','--machine']);
    assert.equal(Object.keys(plan.seal).length,8);assert.deepEqual(inspect(root,'arm64',plan.seal).seal,plan.seal);
  });
  run('x64 and arm64 PE machine check',()=>{peCheck(pe('x64'),'x64');peCheck(pe('arm64'),'arm64');assert.throws(()=>peCheck(pe('x64'),'arm64'));assert.throws(()=>peCheck(Buffer.alloc(64),'x64'))});
  run('wrong native architecture denied',()=>assert.throws(()=>inspect(root,'x64')));
  run('changed snapshot denied',()=>{fs.writeFileSync(snap,'changed');assert.throws(()=>inspect(root,'arm64',plan.seal));fs.writeFileSync(snap,'synthetic snapshot')});
  run('mismatched engine stamp denied',()=>{fs.writeFileSync(stamp,'bad');assert.throws(()=>inspect(root,'arm64'));fs.writeFileSync(stamp,P.engine+'\n')});
  run('external package root denied',()=>{fs.writeFileSync(cfg,JSON.stringify({configVersion:2,packages:[{name:'flutter_tools',rootUri:require('node:url').pathToFileURL(root).href,packageUri:''}]}));assert.throws(()=>inspect(root,'arm64'));fs.writeFileSync(cfg,JSON.stringify(config))});
  run('package traversal denied',()=>{fs.writeFileSync(cfg,JSON.stringify({configVersion:2,packages:[{name:'flutter_tools',rootUri:'../',packageUri:'../'}]}));assert.throws(()=>inspect(root,'arm64'));fs.writeFileSync(cfg,JSON.stringify(config))});
  run('asset-only package without lib dir accepted',()=>{
    fs.mkdirSync(path.join(sdk,'tool-pub-cache','flutter_template_images-5.0.0'),{recursive:true});
    const withAsset={configVersion:2,packages:[
      {name:'flutter_tools',rootUri:'../',packageUri:'lib/'},
      {name:'flutter_template_images',rootUri:'../../../tool-pub-cache/flutter_template_images-5.0.0',packageUri:'lib/'}
    ]};
    fs.writeFileSync(cfg,JSON.stringify(withAsset));
    assert.equal(inspect(root,'arm64').executable,dart);
    fs.writeFileSync(cfg,JSON.stringify(config));
  });
  run('wrong or extra seal denied',()=>{assert.throws(()=>inspect(root,'arm64',{}));assert.throws(()=>inspect(root,'arm64',{...plan.seal,extra:'x'}))});
  run('version output allowlist and path removal',()=>{const result=normalize(JSON.stringify(version),sdk);assert.deepEqual(JSON.parse(result),{flutter:P.flutter,dart:P.dart,frameworkRevision:P.framework,engineRevision:P.engine,channel:'stable'});assert.ok(!result.includes(sdk)&&!result.includes('private'))});
  run('wrong version, root, or oversized output denied',()=>{for(const bad of [{...version,dartSdkVersion:'0.0.0'},{...version,flutterRoot:root},{...version,engineRevision:'secret'},{...version,channel:'master'}])assert.throws(()=>normalize(JSON.stringify(bad),sdk));assert.throws(()=>normalize('x'.repeat(16385),sdk))});
  console.log('FLUTTER_SNAPSHOT_CONTRACT PASS',passed);
} finally {fs.rmSync(root,{recursive:true,force:true})}
