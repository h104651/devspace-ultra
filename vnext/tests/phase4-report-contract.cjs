// Local acceptance evidence only. Never authorizes a runner or deployment.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const specs={
  'appcontainer-acceptance-report.json':{scope:'appcontainer',ids:'ac_dotnet_root_non_leakage ac_core_boundary ac_git_version ac_git_worktree ac_node_npm ac_python_pytest ac_java_version ac_android_platform_tools ac_gradle_test ac_android_apk ac_ipc_boundary ac_dart ac_flutter_test_profile ac_flutter_snapshot'.split(' ')},
  'job-object-acceptance-report.json':{scope:'job-object-arm64',ids:'job_arm64_git job_arm64_gradle_jdk21 job_arm64_dart job_arm64_flutter_version_pub_analyze job_arm64_flutter_test job_arm64_android_javac_d8_jar job_arm64_android_platform_tools_adb job_arm64_android_build_tools_aapt2'.split(' ')},
  'p0-p1-p2-probes-report.json':{scope:'arm64-r2-rca-probes',ids:['p0_appcontainer_dos_canonicalization','p1_flutter_tester_ac_http_ws','p2_android_compat_emulated_x86_x64']}
};
function validate(name,report,runId){
  assert.match(runId,/^[a-f0-9]{32}$/,'RUN_ID_INVALID');
  assert.ok(Object.hasOwn(specs,name),'REPORT_NAME_INVALID');
  const spec=specs[name];
  assert.ok(report&&report.schemaVersion===1&&report.runId===runId&&report.scope===spec.scope&&report.arch==='arm64','REPORT_IDENTITY_MISMATCH');
  if(spec.scope==='appcontainer')assert.equal(report.acceptanceMode,'local-arm64');
  assert.ok(Array.isArray(report.items)&&report.items.length===spec.ids.length,'REPORT_ITEM_COUNT');
  const seen=new Set(),counts={PASS:0,FAIL:0,BLOCKED:0};
  for(const item of report.items){
    assert.ok(item&&spec.ids.includes(item.id)&&!seen.has(item.id),'REPORT_ITEM_ID');
    seen.add(item.id);
    assert.ok(typeof item.status==='string'&&Object.hasOwn(counts,item.status),'REPORT_STATUS_INVALID');
    counts[item.status]++;
    if(item.status==='BLOCKED')assert.ok(typeof item.reason==='string'&&item.reason.length>0,'REPORT_BLOCK_REASON');
    if(item.id==='p2_android_compat_emulated_x86_x64'){
      assert.equal(item.scope,'compat-x86-x64-emulation-non-native');
      assert.equal(item.arch,'x86+x64-emulated-on-arm64');
      assert.equal(item.isArm64Native,false);
      assert.equal(item.nativeArm64Status,'BLOCKED');
    }else{
      assert.equal(item.arch,'arm64');
      assert.equal(item.scope,spec.scope==='arm64-r2-rca-probes'?'appcontainer':spec.scope);
    }
    if(item.id==='ac_dotnet_root_non_leakage'&&item.status==='PASS')assert.equal(item.hostDotnetRootConfigured,true);
  }
  assert.deepEqual(report.counts,counts,'REPORT_COUNTS_MISMATCH');
  assert.equal(report.overallStatus,counts.FAIL?'FAIL':counts.BLOCKED?'BLOCKED':'PASS','REPORT_OVERALL_MISMATCH');
  return report;
}
if(require.main===module){
  try{
    const [file,runId,...extra]=process.argv.slice(2);
    assert.equal(extra.length,0);
    const info=fs.lstatSync(file);
    assert.ok(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1&&info.size<=128*1024);
    assert.equal(path.basename(path.dirname(file)),runId);
    console.log(JSON.stringify(validate(path.basename(file),JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')),runId)));
  }catch(e){console.error('PHASE4_REPORT_REJECTED',e.message);process.exitCode=1;}
}
module.exports={validate,specs};
