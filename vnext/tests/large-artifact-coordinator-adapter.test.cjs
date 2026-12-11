const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {normalizeLargeArtifactManifest,largeArtifactTransferKey,bindLargeArtifactOffer,validLargeArtifactLimit,validateLargeArtifactLocalReceipt,LARGE_ARTIFACT_PART_BYTES:PART}=require('../dist/storage/large-artifact-manifest');
const {LargeArtifactTransferCoordinator}=require('../dist/gateway/large-artifact-coordinator');
const {LargeArtifactReceiver}=require('../scripts/large-artifact-receiver.cjs');
(async()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-coord-test-'));let n=0;const check=async f=>{await f();n++};try{
const hash=b=>crypto.createHash('sha256').update(b).digest('hex'),identity={taskId:'task',deviceId:'device',sessionId:'session',attemptId:'attempt',policyRevision:'a'.repeat(32)};
const bytes=i=>i===17?Buffer.from('tail'):Buffer.alloc(PART,i),h=crypto.createHash('sha256'),partsSha=[];
for(let i=0;i<=17;i++){const b=bytes(i);h.update(b);partsSha.push(hash(b));}
const offer={batchId:'large-'+'a'.repeat(32),name:'fixture.apk',sizeBytes:17*PART+4,sha256:h.digest('hex'),partsSha},m=bindLargeArtifactOffer(identity,offer),key=largeArtifactTransferKey(m);
await check(()=>assert.deepEqual(m,{...identity,...offer}));
await check(()=>assert.notEqual(largeArtifactTransferKey({...m,policyRevision:'b'.repeat(32)}),key));
await check(()=>assert.throws(()=>bindLargeArtifactOffer(identity,{...offer,deviceId:'spoof'}),/MANIFEST_DENIED/));
await check(()=>assert.throws(()=>normalizeLargeArtifactManifest({...m,partsSha:new Array(18)}),/MANIFEST_DENIED/));
await check(()=>assert.throws(()=>normalizeLargeArtifactManifest({...m,name:'CON.apk'}),/MANIFEST_DENIED/));
await check(()=>assert.equal(validLargeArtifactLimit(512*PART+1),false));
await check(()=>assert.equal(validLargeArtifactLimit(16*PART),false));
let bound,live=true,allowed=true;
// Only the adapter is mocked; the coordinator, manifest module, filesystem receiver and bytes are real.
const tasks={bindLargeArtifactTransfer(id,v){assert.deepEqual(id,identity);if(bound)assert.deepEqual(v,bound);bound=v;return key},ownsBoundLargeArtifactTransfer(id,k,v){return live&&k===key&&JSON.stringify(id)===JSON.stringify(identity)&&JSON.stringify(v)===JSON.stringify(bound)},getBoundLargeArtifactManifest(id,k){if(!this.ownsBoundLargeArtifactTransfer(id,k,bound))throw Error('LARGE_ARTIFACT_ATTEMPT_FENCED');return bound}};
let c=new LargeArtifactTransferCoordinator(tasks,new LargeArtifactReceiver(root),()=>allowed);const socket=()=>live;
await check(async()=>assert.deepEqual(await c.begin(identity,offer,socket),{key,missing:Array.from({length:18},(_,i)=>i)}));
await check(async()=>assert.rejects(c.verifyLocal(identity,key,socket),/INCOMPLETE/));
await check(async()=>{await c.put(identity,key,0,bytes(0),socket);c=new LargeArtifactTransferCoordinator(tasks,new LargeArtifactReceiver(root),()=>allowed);assert.equal((await c.begin(identity,offer,socket)).missing.length,17)});
await check(async()=>assert.rejects(c.put(identity,key,1,Buffer.alloc(3),socket),/PART_DENIED/));
await check(async()=>{allowed=false;try{await assert.rejects(c.put(identity,key,1,bytes(1),socket),/FENCED/)}finally{allowed=true}});
await check(async()=>{live=false;try{await assert.rejects(c.begin(identity,offer,socket),/FENCED/)}finally{live=true}});
await check(async()=>{for(let i=1;i<=17;i++)await c.put(identity,key,i,bytes(i),socket);const r=await c.verifyLocal(identity,key,socket);assert.equal(r.sha256,m.sha256);assert.equal(r.status,'verified-local-only')});
await check(()=>assert.throws(()=>validateLargeArtifactLocalReceipt(m,key,{key,sizeBytes:m.sizeBytes,sha256:m.sha256,status:'committed'}),/LOCAL_RECEIPT_DENIED/));
console.log('GATEWAY_LARGE_COORDINATOR_ADAPTER PASS',n,'bytes',offer.sizeBytes,'(TaskStore mocked, receiver real)');
}finally{fs.rmSync(root,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exitCode=1});
