const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {SqliteLargeArtifactReceiver}=require('../dist/cloudflare/large-artifact-receiver');
const {LargeArtifactTransferCoordinator}=require('../dist/gateway/large-artifact-coordinator');
const {R2LargeArtifactPublisher}=require('../dist/cloudflare/large-artifact-publication');
const {largeArtifactTransferKey,LARGE_ARTIFACT_PART_BYTES:P}=require('../dist/storage/large-artifact-manifest');
const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
(async()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-sql-large-'));let db,n=0;const test=async f=>{await f();n++};try{
  const file=path.join(root,'receive.sqlite');let limit=20*P;
  // DO SQL exec is eager, including when the cursor is not consumed.
  const reopen=()=>{db=new DatabaseSync(file);db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');return new SqliteLargeArtifactReceiver({exec(q,...args){const rows=db.prepare(q).all(...args.map(v=>v instanceof ArrayBuffer?new Uint8Array(v):v));return {toArray:()=>rows}}},()=>limit)};
  let receiver=reopen();
  const id={taskId:'task',deviceId:'device',sessionId:'session',attemptId:'attempt',policyRevision:'a'.repeat(32)};
  const size=17*P+4,part=i=>Buffer.alloc(Math.min(P,size-i*P),i+1),hash=crypto.createHash('sha256'),partsSha=[];
  for(let i=0;i<18;i++){const b=part(i);hash.update(b);partsSha.push(digest(b))}
  const offer={batchId:'large-'+'1'.repeat(32),name:'fixture.apk',sizeBytes:size,sha256:hash.digest('hex'),partsSha},m={...id,...offer},key=largeArtifactTransferKey(m);
  let live=true,session=true,bound;const yes=()=>true,allowed=x=>live&&JSON.stringify(x)===JSON.stringify(m);
  // Actual SQL, coordinator and publisher. TaskStore interface and R2 network are test doubles.
  const tasks={bindLargeArtifactTransfer(identity,v){assert.deepEqual(identity,id);if(bound)assert.deepEqual(v,bound);bound=v;return key},getBoundLargeArtifactManifest(identity,k){if(!this.ownsBoundLargeArtifactTransfer(identity,k,bound))throw Error('FENCED');return bound},ownsBoundLargeArtifactTransfer(identity,k,v){return live&&k===key&&JSON.stringify(identity)===JSON.stringify(id)&&JSON.stringify(v)===JSON.stringify(bound)}};
  let stored,head,puts=0,failPut=false,wrongRead=false,revoked=false,charges=0,gets=0;
  const bucket={async head(){return head},async put(k,stream,opts){puts++;if(failPut)throw Error('PUT_FAILED');assert.equal(k,'large-v1/'+key+'/payload');assert.equal(opts.onlyIf.etagDoesNotMatch,'*');const chunks=[],reader=stream.getReader();try{for(;;){const r=await reader.read();if(r.done)break;assert.ok(r.value.length<=P);chunks.push(Buffer.from(r.value))}}finally{reader.releaseLock()};stored=Buffer.concat(chunks);assert.equal(digest(stored),opts.sha256);head={size:stored.length,etag:'v1',customMetadata:opts.customMetadata};return head},async get(k,opts){assert.equal(k,'large-v1/'+key+'/payload');assert.equal(opts.onlyIf.etagMatches,'v1');const {offset,length}=opts.range,b=Buffer.from(stored.subarray(offset,offset+length));if(wrongRead)b[0]^=1;if(revoked)live=false;return {...head,range:{offset,length},arrayBuffer:async()=>b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength)}}};
  const quota={assertDurableReady(){},getLimits(){return {maxSingleArtifactBytes:limit}},async reservePut(n){assert.equal(n,size);charges++},async reserveGet(){gets++}};
  const publisher=new R2LargeArtifactPublisher(bucket,quota,()=>new TransformStream());
  let coord=new LargeArtifactTransferCoordinator(tasks,receiver,()=>session,publisher);const socket=()=>live;
  await test(async()=>{const r=await coord.begin(id,offer,socket);assert.equal(r.key,key);assert.equal(r.missing.length,18)});
  await test(async()=>{assert.equal(await receiver.begin(m,yes),key);await assert.rejects(receiver.begin({...m,sha256:'0'.repeat(64)},yes),/CONFLICT/)});
  await test(async()=>assert.rejects(receiver.readVerifiedPart(key,0,allowed),/NOT_VERIFIED/));
  await test(async()=>{await assert.rejects(coord.publishR2(id,key,socket),/INCOMPLETE/);assert.equal(puts,0)});
  await test(async()=>{await coord.put(id,key,17,part(17),socket);await coord.put(id,key,0,part(0),socket);await coord.put(id,key,0,part(0),socket);await assert.rejects(coord.put(id,key,0,part(1),socket),/PART_DENIED/)});
  await test(async()=>{db.close();receiver=reopen();coord=new LargeArtifactTransferCoordinator(tasks,receiver,()=>session,publisher);assert.deepEqual((await coord.begin(id,offer,socket)).missing,Array.from({length:16},(_,i)=>i+1))});
  await test(async()=>{session=false;try{await assert.rejects(coord.put(id,key,1,part(1),socket),/FENCED/)}finally{session=true}});
  await test(async()=>{limit=16*P;try{await assert.rejects(receiver.begin(m,yes),/LOGICAL_LIMIT/)}finally{limit=20*P}});
  await test(async()=>{const tooBig={...m,batchId:'large-'+'2'.repeat(32),sizeBytes:20*P+1,partsSha:Array(21).fill(m.sha256)};await assert.rejects(receiver.begin(tooBig,yes),/LOGICAL_LIMIT/)});
  await test(async()=>{const second={...m,batchId:'large-'+'2'.repeat(32)};await receiver.begin(second,yes);await assert.rejects(receiver.begin({...m,batchId:'large-'+'3'.repeat(32)},yes),/SQL_QUOTA/);assert.equal(await receiver.begin(m,yes),key)});
  await test(async()=>{for(let i=1;i<17;i++)await coord.put(id,key,i,part(i),socket);assert.deepEqual(await receiver.missing(key,allowed),[]);const receipt=await coord.verifyLocal(id,key,socket);assert.equal(receipt.sha256,m.sha256);assert.equal(receipt.status,'verified-local-only');assert.deepEqual(Buffer.from(await receiver.readVerifiedPart(key,17,allowed)),part(17))});
  await test(async()=>{failPut=true;await assert.rejects(coord.publishR2(id,key,socket),/PUT_FAILED|ABORTED/);failPut=false;assert.equal(charges,1);assert.equal(puts,1)});
  await test(async()=>{const receipt=await coord.publishR2(id,key,socket);assert.equal(receipt.sha256,m.sha256);assert.equal(receipt.status,'verified-r2-only');assert.equal(puts,2);assert.equal(charges,2);assert.equal(stored.length,size)});
  await test(async()=>{db.close();receiver=reopen();coord=new LargeArtifactTransferCoordinator(tasks,receiver,()=>session,publisher);await coord.publishR2(id,key,socket);assert.equal(puts,2)});
  await test(async()=>{wrongRead=true;try{await assert.rejects(coord.publishR2(id,key,socket),/READBACK_INTEGRITY/)}finally{wrongRead=false}assert.equal(puts,2)});
  await test(async()=>{revoked=true;try{await assert.rejects(coord.publishR2(id,key,socket),/FENCED/)}finally{revoked=false;live=true}});
  await test(async()=>{db.prepare('UPDATE large_v1_parts SET payload=? WHERE transferKey=? AND partIndex=0').run(part(1),key);await assert.rejects(coord.publishR2(id,key,socket),/PART_INTEGRITY/);await assert.rejects(receiver.readVerifiedPart(key,0,allowed),/PART_INTEGRITY/);assert.equal(puts,2)});
  await test(async()=>{db.prepare('DELETE FROM large_v1_parts WHERE transferKey=? AND partIndex=0').run(key);await assert.rejects(receiver.put(key,0,part(0),allowed),/VERIFIED_PART_MISSING/);await assert.rejects(receiver.missing(key,allowed),/VERIFIED_PART_MISSING/)});
  await test(async()=>{const noPublisher=new LargeArtifactTransferCoordinator(tasks,receiver,()=>true);await assert.rejects(noPublisher.publishR2(id,key,socket),/PUBLICATION_UNAVAILABLE/)});
  assert.ok(gets>0);console.log('LARGE_SQLITE_R2_CHAIN PASS',n,'bytes',size,'(real on-disk SQLite, mock TaskStore/R2/quota)');
}finally{if(db)db.close();fs.rmSync(root,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exitCode=1});
