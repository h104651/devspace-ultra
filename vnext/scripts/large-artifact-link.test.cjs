const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {publishLarge,PART}=require('./large-artifact-spool.cjs');
const {LargeArtifactReceiver}=require('./large-artifact-receiver.cjs');
const {makeLocalEndpoint,uploadLocal}=require('./large-artifact-link.cjs');
(async()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-link-'));let passed=0;const test=async f=>{await f();passed++};try{
const [work,spool,incoming]=['work','spool','incoming'].map(n=>{const d=path.join(root,n);fs.mkdirSync(d);return d});
const name='fixture.apk',fd=fs.openSync(path.join(work,name),'wx');try{for(let i=0;i<20;i++)fs.writeFileSync(fd,Buffer.alloc(PART,i));fs.writeFileSync(fd,Buffer.from('tail'))}finally{fs.closeSync(fd)}
const ctx={taskId:'task-1',deviceId:'device-1',sessionId:'session-1',attemptId:'attempt-1',policyRevision:'a'.repeat(32)};let live=true;const allowed=x=>live&&Object.keys(ctx).every(k=>ctx[k]===x[k]);
const r=publishLarge(work,spool,name,name,()=>true);let receiver=new LargeArtifactReceiver(incoming),endpoint=makeLocalEndpoint(receiver,ctx,r,name,allowed);const upload=(exchange=endpoint,context=ctx,receipt=r,approved=name)=>uploadLocal(spool,receipt,context,approved,exchange,allowed);let sent=0;
await test(async()=>{await assert.rejects(upload(async q=>{const a=await endpoint(q);if(q.type==='LARGE_LOCAL_PART'&&++sent===5)throw Error('LINK_LOST');return a}),/LINK_LOST/);assert.equal(sent,5);assert.equal(fs.existsSync(path.join(spool,r.batchId,'receipt.json')),true)});
await test(async()=>{receiver=new LargeArtifactReceiver(incoming);endpoint=makeLocalEndpoint(receiver,ctx,r,name,allowed);sent=0;const done=await upload(async q=>{if(q.type==='LARGE_LOCAL_PART')sent++;return endpoint(q)});assert.equal(sent,16);assert.equal(done.sha256,r.sha256);assert.equal(done.sizeBytes,20*PART+4)});
await test(async()=>{sent=0;await upload(async q=>{if(q.type==='LARGE_LOCAL_PART')sent++;return endpoint(q)});assert.equal(sent,0)});
await test(async()=>assert.rejects(upload(endpoint,{...ctx,sessionId:'wrong'}),/FENCED/));
await test(async()=>assert.rejects(upload(endpoint,{...ctx,policyRevision:'b'.repeat(32)}),/FENCED/));
await test(async()=>assert.rejects(upload(endpoint,ctx,r,'other.apk'),/APPROVAL_DENIED/));
await test(async()=>assert.rejects(upload(endpoint,ctx,{...r,sha256:'0'.repeat(64)}),/RECEIPT_MISMATCH/));
await test(async()=>assert.rejects(upload(async q=>({...await endpoint(q),messageId:'wrong'})),/ACK_DENIED/));
await test(async()=>assert.rejects(upload(async q=>({...await endpoint(q),attemptId:'wrong'})),/ACK_DENIED/));
await test(async()=>assert.rejects(upload(async q=>({...await endpoint(q),key:'0'.repeat(64)})),/ACK_DENIED/));
await test(async()=>assert.rejects(upload(async q=>({...await endpoint(q),missing:[0,0]})),/MISSING_DENIED/));
await test(async()=>assert.rejects(upload(async q=>({...await endpoint(q),missing:[21]})),/MISSING_DENIED/));
await test(async()=>assert.rejects(upload(async q=>endpoint({...q,deviceId:'spoof'})),/PROTOCOL_DENIED/));
await test(async()=>assert.rejects(upload(async q=>{const a=await endpoint(q);if(q.type==='LARGE_LOCAL_FINISH')a.receipt.status='committed';return a}),/TERMINAL_RECEIPT_DENIED/));
await test(async()=>{try{await assert.rejects(upload(async q=>{const a=await endpoint(q);live=false;return a}),/FENCED/)}finally{live=true}});
await test(async()=>{await upload();assert.equal(fs.existsSync(path.join(work,name)),true);assert.equal(fs.existsSync(path.join(spool,r.batchId,'payload.bin')),true)});
console.log('LARGE_ARTIFACT_LOCAL_LINK PASS',passed,'actual bytes',r.sizeBytes,'resumed parts 16/21');
}finally{fs.rmSync(root,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exitCode=1});
