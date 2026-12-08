// Trusted hosted fixture only. Native Dart SDK, no Flutter/Android claim.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const VERSION='3.11.5';
function stageDartFixture(offline,workspace) {
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.equal(process.platform,'win32');
  assert.ok(['x64','arm64'].includes(process.arch));
  const canon=p=>fs.realpathSync(p),home=process.env.DSU_FIXTURE_DART_ROOT;
  assert.ok(home&&path.isAbsolute(home));
  const source=canon(home),destination=path.join(offline,'sdk','dart');
  assert.equal(source.toLowerCase(),path.resolve(home).toLowerCase(),'SDK root reparse denied');
  const machine=process.arch==='arm64'?0xaa64:0x8664;
  function verifyPe(file) {
    const st=fs.lstatSync(file);
    assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.size>=64&&st.size<=128*1024*1024);
    const b=fs.readFileSync(file),pe=b.readUInt32LE(0x3c);
    assert.ok(b.readUInt16LE(0)===0x5a4d&&pe<=b.length-6&&b.readUInt32LE(pe)===0x4550);
    assert.equal(b.readUInt16LE(pe+4),machine,'Dart SDK architecture mismatch');
  }
  verifyPe(path.join(source,'bin','dart.exe'));
  assert.equal(fs.readFileSync(path.join(source,'version'),'utf8').trim(),VERSION);
  let entries=0,bytes=0;
  function copy(src,dst,depth=0) {
    assert.ok(depth<=32&&++entries<=50000,'Dart SDK staging entry limit');
    const info=fs.lstatSync(src);
    assert.ok(!info.isSymbolicLink()&&canon(src).toLowerCase()===path.resolve(src).toLowerCase(),'Dart source reparse denied');
    if(info.isDirectory()) {
      fs.mkdirSync(dst);
      for(const name of fs.readdirSync(src)) copy(path.join(src,name),path.join(dst,name),depth+1);
    } else {
      assert.ok(info.isFile(),'Nonregular Dart SDK file denied');
      bytes+=info.size;
      assert.ok(bytes<=1024*1024*1024,'Dart SDK staging byte limit');
      fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);
    }
  }
  copy(source,destination);
  const dart=canon(path.join(destination,'bin','dart.exe'));
  verifyPe(dart);
  assert.ok(fs.statSync(path.join(destination,'bin','snapshots')).isDirectory());
  const workdir=path.join(workspace,'dart-fixture');
  fs.mkdirSync(path.join(workdir,'lib'),{recursive:true});
  // A fresh, dependency-free package exercises real offline pub resolution,
  // analysis and non-mutating formatter checks. No pub.dev cache inheritance.
  const manifest="name: dsu_dart_fixture\nversion: 1.0.0\npublish_to: none\nenvironment:\n  sdk: '>=3.11.0 <4.0.0'\n";
  const code='int sum(int a, int b) => a + b;\n';
  const manifestPath=path.join(workdir,'pubspec.yaml'),codePath=path.join(workdir,'lib','fixture.dart');
  fs.writeFileSync(manifestPath,manifest,{flag:'wx'});
  fs.writeFileSync(codePath,code,{flag:'wx'});
  const lock=path.join(workdir,'pubspec.lock'),config=path.join(workdir,'.dart_tool','package_config.json');
  assert.equal(fs.existsSync(lock),false);assert.equal(fs.existsSync(config),false);
  console.log('STAGED_REAL_DART_SDK',process.arch,VERSION,entries,bytes,crypto.createHash('sha256').update(fs.readFileSync(dart)).digest('hex'));
  return {dart,toolDirectory:canon(path.dirname(dart)),destination:canon(destination),workdir:canon(workdir),
    verifyPub(generated) {
      const lockBytes=fs.readFileSync(lock);
      assert.deepEqual(generated,lockBytes);
      assert.match(lockBytes.toString(),/^packages: \{\}\r?$/m);
      const cfg=JSON.parse(fs.readFileSync(config,'utf8'));
      assert.equal(cfg.configVersion,2);
      assert.equal(cfg.packages.length,1);
      assert.equal(cfg.packages[0].name,'dsu_dart_fixture');
      assert.equal(cfg.packages[0].packageUri,'lib/');
      const resolved=new URL(cfg.packages[0].rootUri,require('node:url').pathToFileURL(config));
      assert.equal(canon(require('node:url').fileURLToPath(resolved)).toLowerCase(),canon(workdir).toLowerCase());
      return lockBytes;
    },
    verifyUnchanged(lockBytes) {
      assert.deepEqual(fs.readFileSync(lock),lockBytes,'Analysis/format must preserve resolved lock');
      assert.equal(fs.readFileSync(manifestPath,'utf8'),manifest);
      assert.equal(fs.readFileSync(codePath,'utf8'),code,'Format check must not edit input');
    }
  };
}
module.exports={stageDartFixture};
