const assert=require('node:assert/strict'),crypto=require('node:crypto');
const {R2LargeArtifactPublisher}=require('../dist/cloudflare/large-artifact-publication');
const {largeArtifactTransferKey,LARGE_ARTIFACT_PART_BYTES:P}=require('../dist/storage/large-artifact-manifest');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function fixture(size=17*P+4){const part=i=>Buffer.alloc(Math.min(P,size-i*P),i+1),h=crypto.createHash('sha256'),partsSha=[];for(let i=0;i<Math.ceil(size/P);i++){const b=part(i);h.update(b);partsSha.push(sha(b))}const m={taskId:'task',deviceId:'device',sessionId:'session',attemptId:'attempt',policyRevision:'a'.repeat(32),batchId:'large-'+'a'.repeat(32),name:'fixture.apk',sizeBytes:size,sha256:h.digest('hex'),partsSha};return {m,part,receipt:{key:largeArtifactTransferKey(m),sizeBytes:size,sha256:m.sha256,status:'verified-local-only'}}}
function setup(f=fixture()){
  let stored,meta,puts=0,heads=0,gets=0,putReservations=0,getReservations=0,reads=0,maxChunk=0;
  const controls={ready:true,limit:20*P,failQuota:false,failPut:false,corrupt:false,wrongRange:false,live:true,conflict:false,wrongEtag:false};
  const quota={assertDurableReady(){if(!controls.ready)throw Error('ACCOUNTING_UNAVAILABLE')},getLimits(){return {maxSingleArtifactBytes:controls.limit}},async reservePut(n){if(controls.failQuota)throw Error('QUOTA_DENIED');assert.equal(n,f.m.sizeBytes);putReservations++},async reserveGet(){getReservations++}};
  const bucket={async head(){heads++;assert.ok(getReservations>=heads+gets);return meta},async put(k,stream,opts){puts++;assert.ok(putReservations>=puts);assert.equal(opts.onlyIf.etagDoesNotMatch,'*');assert.equal(opts.sha256,f.m.sha256);if(controls.failPut)throw Error('PUT_FAILED');if(controls.conflict)return null;const reader=stream.getReader(),chunks=[];try{for(;;){const {value,done}=await reader.read();if(done)break;maxChunk=Math.max(maxChunk,value.byteLength);chunks.push(Buffer.from(value))}}finally{reader.releaseLock()}const b=Buffer.concat(chunks);assert.equal(b.length,f.m.sizeBytes);assert.equal(sha(b),opts.sha256);stored=b;meta={size:b.length,etag:'v1',customMetadata:opts.customMetadata};return meta},async get(k,opts){gets++;assert.ok(getReservations>=heads+gets);assert.equal(opts.onlyIf.etagMatches,meta.etag);const {offset,length}=opts.range;assert.ok(length<=P);const b=Buffer.from(stored.subarray(offset,offset+length));if(controls.corrupt)b[0]^=1;return {...meta,etag:controls.wrongEtag?'changed':meta.etag,range:{offset,length:controls.wrongRange?length+1:length},arrayBuffer:async()=>b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength)}}};
  const make=()=>new R2LargeArtifactPublisher(bucket,quota,()=>new TransformStream());let publisher=make();
  const run=(opts={})=>publisher.publish(opts.m||f.m,opts.receipt||f.receipt,opts.read|| (async i=>{reads++;return f.part(i)}),()=>controls.live);
  return {controls,run,make,stats:()=>({puts,heads,gets,putReservations,getReservations,reads,maxChunk}),restart:()=>publisher=make()};
}
(async()=>{let n=0;const test=async fn=>{await fn();n++};const f=fixture();const x=setup(f);
await test(async()=>{const r=await x.run();assert.equal(r.status,'verified-r2-only');assert.equal(r.sha256,f.m.sha256);assert.deepEqual(x.stats(),{puts:1,heads:2,gets:18,putReservations:1,getReservations:20,reads:18,maxChunk:P})});
await test(async()=>{x.restart();await x.run();assert.equal(x.stats().puts,1);assert.equal(x.stats().reads,18)});
await test(async()=>{x.controls.corrupt=true;await assert.rejects(x.run(),/READBACK_INTEGRITY/);x.controls.corrupt=false;assert.equal(x.stats().puts,1)});
await test(async()=>{x.controls.wrongRange=true;await assert.rejects(x.run(),/READBACK_MISSING/);x.controls.wrongRange=false});
await test(async()=>{x.controls.wrongEtag=true;await assert.rejects(x.run(),/READBACK_MISSING/);x.controls.wrongEtag=false});
await test(async()=>{const y=setup();y.controls.ready=false;await assert.rejects(y.run(),/ACCOUNTING_UNAVAILABLE/);assert.equal(y.stats().heads,0)});
await test(async()=>{const y=setup();y.controls.limit=17*P;await assert.rejects(y.run(),/LOGICAL_LIMIT/);assert.equal(y.stats().heads,0)});
await test(async()=>{const y=setup(fixture(20*P+1));await assert.rejects(y.run(),/LOGICAL_LIMIT/);assert.equal(y.stats().heads,0)});
await test(async()=>{const y=setup();y.controls.failQuota=true;await assert.rejects(y.run(),/QUOTA_DENIED/);assert.equal(y.stats().puts,0)});
await test(async()=>{const y=setup();y.controls.live=false;await assert.rejects(y.run(),/FENCED/);assert.equal(y.stats().heads,0)});
await test(async()=>{const y=setup();await assert.rejects(y.run({receipt:{...f.receipt,status:'committed'}}),/RECEIPT_DENIED/);assert.equal(y.stats().heads,0)});
await test(async()=>{const y=setup();await assert.rejects(y.run({read:async i=>i===2?Buffer.alloc(P):f.part(i)}),/PART_INTEGRITY|ABORTED/);assert.equal(y.stats().putReservations,1)});
await test(async()=>{const y=setup();y.controls.failPut=true;await assert.rejects(y.run(),/PUT_FAILED|ABORTED/);assert.equal(y.stats().putReservations,1);y.controls.failPut=false;await y.run();assert.equal(y.stats().putReservations,2)});
await test(async()=>{const y=setup();y.controls.conflict=true;await assert.rejects(y.run(),/CONDITIONAL_CONFLICT|ABORTED/);assert.equal(y.stats().putReservations,1)});
await test(async()=>{const y=setup();await assert.rejects(y.run({read:async i=>{if(i===2)y.controls.live=false;return f.part(i)}}),/FENCED|ABORTED/);assert.equal(y.stats().putReservations,1)});
await test(async()=>{const y=setup(fixture(20*P));const r=await y.run();assert.equal(r.sizeBytes,20*P);assert.equal(y.stats().maxChunk,P)});
await test(async()=>{const y=setup();await y.run();const b1=y.stats().getReservations;const vr=await y.make().verifyPublished(f.m,()=>true);assert.equal(vr.sha256,f.m.sha256);assert.ok(y.stats().getReservations>b1);y.controls.corrupt=true;await assert.rejects(y.make().verifyPublished(f.m,()=>true),/READBACK_INTEGRITY/);y.controls.corrupt=false});
console.log('LARGE_R2_PUBLICATION PASS',n,'(mock R2 and quota, real stream and SHA-256, max 20 MiB)');
})().catch(e=>{console.error(e);process.exitCode=1});
