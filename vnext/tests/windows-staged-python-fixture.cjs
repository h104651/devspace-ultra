// Trusted hosted fixture only. Copy a real native interpreter and pinned wheels
// into the existing owner-protected, AppContainer read-only tool directory.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
function stagePythonFixture(offline,workspace,port) {
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.equal(process.platform,'win32');
  const sourceExe=process.env.DSU_FIXTURE_PYTHON_EXE;
  const packages=process.env.DSU_FIXTURE_PYTHON_PACKAGES;
  const version=process.env.DSU_FIXTURE_PYTHON_VERSION;
  assert.ok(sourceExe&&packages&&path.isAbsolute(sourceExe)&&path.isAbsolute(packages));
  assert.match(version,/^Python 3\.13\.[0-9]+$/);
  assert.equal(path.basename(sourceExe).toLowerCase(),'python.exe');
  const canon=p=>fs.realpathSync(p);
  const source=path.dirname(canon(sourceExe));
  const destination=path.join(offline,'tools','python');
  const expectedMachine=process.arch==='arm64'?0xaa64:0x8664;
  assert.ok(['arm64','x64'].includes(process.arch));
  function verifyPe(file) {
    const b=fs.readFileSync(file);
    assert.ok(b.length>=64&&b.readUInt16LE(0)===0x5a4d);
    const pe=b.readUInt32LE(0x3c);
    assert.ok(pe<=b.length-6&&b.readUInt32LE(pe)===0x4550);
    assert.equal(b.readUInt16LE(pe+4),expectedMachine,'Python executable must be native');
  }
  verifyPe(sourceExe);
  let count=0,bytes=0;
  function copy(src,dst,depth=0,skip=new Set()) {
    assert.ok(depth<=24&&++count<=20000,'Python staging entry bound');
    const info=fs.lstatSync(src);
    assert.ok(!info.isSymbolicLink()&&canon(src).toLowerCase()===path.resolve(src).toLowerCase(),'Python source reparse path denied');
    if(info.isDirectory()) {
      fs.mkdirSync(dst);
      for(const name of fs.readdirSync(src)) {
        if(name==='__pycache__'||skip.has(name.toLowerCase()))continue;
        copy(path.join(src,name),path.join(dst,name),depth+1);
      }
    } else {
      assert.ok(info.isFile(),'Nonregular Python source denied');
      bytes+=info.size;
      assert.ok(bytes<=256*1024*1024,'Python staging byte bound');
      fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);
    }
  }
  fs.mkdirSync(destination);
  for(const name of fs.readdirSync(source)) {
    if(/^python\.exe$/i.test(name)||/\.dll$/i.test(name))copy(path.join(source,name),path.join(destination,name));
  }
  copy(path.join(source,'DLLs'),path.join(destination,'DLLs'));
  copy(path.join(source,'Lib'),path.join(destination,'Lib'),0,new Set(['site-packages','test','tests','idlelib','tkinter','turtledemo','ensurepip']));
  // No host site-packages, user config or executable pip environment is inherited.
  const site=path.join(destination,'Lib','site-packages');
  fs.mkdirSync(site);
  for(const name of fs.readdirSync(packages)) {
    if(name==='bin'||name==='Scripts'||name==='__pycache__')continue;
    assert.ok(!/\.(pth|exe|cmd|bat|dll|pyd)$/i.test(name),'Unexpected root wheel startup or executable content');
    copy(path.join(packages,name),path.join(site,name));
  }
  const python=canon(path.join(destination,'python.exe'));
  verifyPe(python);
  assert.ok(fs.existsSync(path.join(site,'pytest','__init__.py')));
  assert.ok(fs.existsSync(path.join(site,'pytest-8.4.2.dist-info','METADATA')));
  const expected={schemaVersion:1,tests:3,passed:3,failed:0,exitCode:0,pytest:'8.4.2'};
  fs.writeFileSync(path.join(workspace,'pytest.ini'),'[pytest]\naddopts = -p no:cacheprovider\ntestpaths = test_phase4_python.py\n',{flag:'wx'});
  const pyString=JSON.stringify;
  fs.writeFileSync(path.join(workspace,'test_phase4_python.py'),[
    'import os, socket, sys, pytest',
    'def test_sum():',
    '    assert 17 + 25 == 42',
    'def test_product():',
    '    assert 17 * 25 == 425',
    'def test_offline_boundary():',
    '    assert sys.flags.isolated == 1',
    '    assert pytest.__version__ == "8.4.2"',
    '    assert os.path.normcase(sys.executable) == os.path.normcase('+pyString(python)+')',
    '    assert os.path.normcase(pytest.__file__).startswith(os.path.normcase('+pyString(site+path.sep)+'))',
    '    assert os.environ.get("DSU_SYNTHETIC_PRIVATE_ENV") is None',
    '    assert os.environ.get("DSU_FIXTURE_PYTHON_EXE") is None',
    '    assert os.environ.get("NODE_OPTIONS") is None',
    '    assert os.environ.get("PIP_NO_INDEX") == "1"',
    '    with pytest.raises(OSError):',
    '        with socket.create_connection(("127.0.0.1", '+Number(port)+'), timeout=1): pass',
    '    with pytest.raises(OSError):',
    '        with open('+pyString(path.join(destination,'python-write-denied.txt'))+', "x"): pass',
    ''
  ].join('\n'),{flag:'wx'});
  fs.writeFileSync(path.join(workspace,'conftest.py'),[
    'import json, pytest',
    'reports = []',
    'def pytest_runtest_logreport(report):',
    '    if report.when == "call": reports.append(report.outcome)',
    'def pytest_sessionfinish(session, exitstatus):',
    '    with open("pytest-result.json", "x", encoding="utf-8") as f:',
    '        json.dump(dict(schemaVersion=1, tests=len(reports), passed=reports.count("passed"), failed=reports.count("failed"), exitCode=int(exitstatus), pytest=pytest.__version__), f)',
    ''
  ].join('\n'),{flag:'wx'});
  console.log('STAGED_REAL_PYTHON_DISTRIBUTION',process.arch,version,count,bytes,crypto.createHash('sha256').update(fs.readFileSync(python)).digest('hex'));
  return {python,toolDirectory:canon(destination),version,expected};
}
module.exports={stagePythonFixture};
