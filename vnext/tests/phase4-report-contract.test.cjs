const assert=require('node:assert/strict');
const {validate,specs}=require('./phase4-report-contract.cjs');
const runId='a'.repeat(32);
const ac='appcontainer-acceptance-report.json',job='job-object-acceptance-report.json',rca='p0-p1-p2-probes-report.json';
function sample(name){
  const spec=specs[name];
  const items=spec.ids.map(id=>({id,scope:spec.scope==='arm64-r2-rca-probes'?'appcontainer':spec.scope,arch:'arm64',status:'PASS'}));
  if(name===ac)items[0].hostDotnetRootConfigured=true;
  if(name===rca)Object.assign(items[2],{scope:'compat-x86-x64-emulation-non-native',arch:'x86+x64-emulated-on-arm64',isArm64Native:false,nativeArm64Status:'BLOCKED'});
  return {schemaVersion:1,runId,scope:spec.scope,arch:'arm64',acceptanceMode:'local-arm64',overallStatus:'PASS',counts:{PASS:items.length,FAIL:0,BLOCKED:0},items};
}
function reject(name,mutate){const value=sample(name);mutate(value);assert.throws(()=>validate(name,value,runId));}
const cases=[
  ...[ac,job,rca].map(name=>()=>assert.equal(validate(name,sample(name),runId).overallStatus,'PASS')),
  ()=>reject(ac,r=>r.runId='b'.repeat(32)),
  ()=>reject(ac,r=>delete r.runId),
  ()=>reject(ac,r=>r.items.pop()),
  ()=>reject(ac,r=>r.items[1].id=r.items[0].id),
  ()=>reject(ac,r=>r.items[1].id='unknown'),
  ()=>reject(ac,r=>r.items[1].status='SKIP'),
  ()=>reject(ac,r=>r.items[1].status=['PASS']),
  ()=>reject(ac,r=>r.counts.PASS--),
  ()=>reject(ac,r=>r.overallStatus='BLOCKED'),
  ()=>reject(ac,r=>r.items[0].hostDotnetRootConfigured=false),
  ()=>reject(job,r=>r.items[0].scope='appcontainer'),
  ()=>reject(rca,r=>r.items[2].isArm64Native=true),
  ()=>reject(rca,r=>r.items[2].arch='arm64'),
  ()=>{const r=sample(ac);Object.assign(r.items[1],{status:'BLOCKED',reason:'TEST_BLOCKED'});r.counts.PASS--;r.counts.BLOCKED++;r.overallStatus='BLOCKED';assert.equal(validate(ac,r,runId).overallStatus,'BLOCKED');delete r.items[1].reason;assert.throws(()=>validate(ac,r,runId));}
];
for(const check of cases)check();
console.log('PHASE4_REPORT_CONTRACT PASS',cases.length);
