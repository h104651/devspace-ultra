const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {withReceiverLock,readLargePartAsync,LOCK}=require('./large-artifact-io.cjs');
const {LargeArtifactReceiver,PART}=require('./large-artifact-receiver.cjs');
const {publishLarge}=require('./large-artifact-spool.cjs');
async function main(){const root=await fs.mkdtemp(path.join(os.tmpdir(),'dsu-large-io-'));let child,n=0;const test=async f=>{await f();n++};try{
  const work=path.join(root,'work'),spool=path.join(root,'spool'),incoming=path.join(root,'incoming');for(const d of [work,spool,incoming])await fs.mkdir(d);
  const name='fixture.apk',h=await fs.open(path.join(work,name),'wx');try{for(let i=0;i<17;i++)await h.writeFile(Buffer.alloc(PART,i));await h.writeFile(Buffer.from('tail'));}finally{await h.close();}
  const r=publishLarge(work,spool,name,name,()=>true),yes=()=>true;
  await test(async()=>{const digest=crypto.createHash('sha256');for(let i=0;i<r.partsSha.length;i++)digest.update(await readLargePartAsync(spool,r,i,yes));assert.equal(digest.digest('hex'),r.sha256);});
  await test(async()=>assert.deepEqual(await readLargePartAsync(spool,r,17,yes),Buffer.from('tail')));
  await test(async()=>assert.rejects(readLargePartAsync(spool,r,18,yes),/RECEIPT_DENIED/));
  await test(async()=>assert.rejects(readLargePartAsync(spool,{...r,sha256:'0'.repeat(64)},0,yes),/RECEIPT_MISMATCH/));
  await test(async()=>assert.rejects(readLargePartAsync(spool,r,0,()=>false),/FENCED/));
  await test(async()=>{let calls=0;await assert.rejects(readLargePartAsync(spool,r,0,()=>++calls===1),/FENCED/);});
  const m={taskId:'task',deviceId:'device',sessionId:'session',attemptId:'attempt',policyRevision:'a'.repeat(32),batchId:r.batchId,name,sizeBytes:r.sizeBytes,sha256:r.sha256,partsSha:r.partsSha};
  const receiver=new LargeArtifactReceiver(incoming);let key;
  await test(async()=>{key=await receiver.begin(m,yes);await receiver.put(key,0,await readLargePartAsync(spool,r,0,yes),yes);});
  await test(async()=>{const k=await receiver.begin({...m,policyRevision:'b'.repeat(32)},yes);assert.notEqual(k,key);assert.equal((await receiver.missing(k,yes)).length,18);});
  await test(async()=>{let release,entered;const ready=new Promise(r=>entered=r);const wait=new Promise(r=>release=r);const active=withReceiverLock(incoming,async()=>{entered();await wait});await ready;try{await assert.rejects(new LargeArtifactReceiver(incoming).missing(key,yes),/LOCK_HELD/)}finally{release();await active}});
  await test(async()=>{await assert.rejects(withReceiverLock(incoming,()=>{throw Error('fixture-error')}),/fixture-error/);await assert.rejects(fs.lstat(path.join(incoming,LOCK)),/ENOENT/)});
  await test(async()=>{child=spawn(process.execPath,['-e',"const {withReceiverLock}=require(process.argv[1]);withReceiverLock(process.argv[2],async()=>{process.send('locked');await new Promise(()=>{setInterval(()=>{},1000)})}).catch(e=>{console.error(e);process.exitCode=1})",path.join(__dirname,'large-artifact-io.cjs'),incoming],{stdio:['ignore','ignore','inherit','ipc']});const stopped=once(child,'exit');let timer;try{const [msg]=await Promise.race([once(child,'message'),stopped.then(()=>{throw Error('child exited early')}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('child lock timeout')),10000)})]);assert.equal(msg,'locked');await assert.rejects(receiver.missing(key,yes),/LOCK_HELD/);}finally{clearTimeout(timer);child.kill('SIGKILL');await stopped;child=null;}});
  await test(async()=>{const marker=JSON.parse(await fs.readFile(path.join(incoming,LOCK),'utf8'));assert.equal(marker.schemaVersion,1);await assert.rejects(new LargeArtifactReceiver(incoming).missing(key,yes),/LOCK_HELD/);assert.equal(await fs.readFile(path.join(incoming,LOCK),'utf8'),JSON.stringify(marker));});
  await test(async()=>{ // Fixture operator has independently joined the killed process. No production auto-unlock.
    await fs.unlink(path.join(incoming,LOCK));assert.deepEqual(await new LargeArtifactReceiver(incoming).missing(key,yes),Array.from({length:17},(_,i)=>i+1));});
  await test(async()=>{const p=path.join(spool,r.batchId,'payload.bin'),file=await fs.open(p,'r+');try{await file.write(Buffer.from([255]),0,1,0);}finally{await file.close()}await assert.rejects(readLargePartAsync(spool,r,0,yes),/COPY_MISMATCH/);});
  console.log('LARGE_ARTIFACT_ASYNC_IO_LOCK PASS',n,'actual bytes',r.sizeBytes,'child SIGKILL retained lock');
}finally{if(child)child.kill('SIGKILL');await fs.rm(root,{recursive:true,force:true})}}
main().catch(e=>{console.error(e);process.exitCode=1});
