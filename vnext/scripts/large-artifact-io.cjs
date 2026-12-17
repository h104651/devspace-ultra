// Bounded async source reads and cooperative cross-process receiver exclusion.
// Roots must be provisioned by the trusted owner, not writable by task code.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const PART=1048576,MAX=512*PART,LIMIT=65536;
const LOCK='.receiver.lock';
const check=(v,e)=>{if(!v)throw Error(e)};
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
async function direct(dir){const s=await fs.lstat(dir);check(path.isAbsolute(dir)&&s.isDirectory()&&!s.isSymbolicLink()&&path.relative(dir,await fs.realpath(dir))==='','LARGE_ROOT_DENIED');return dir;}
function same(a,b){check(a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs&&b.nlink===1,'LARGE_FILE_CHANGED');}
async function openRegular(file,max){const s=await fs.lstat(file);check(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.size<=max&&path.relative(file,await fs.realpath(file))==='','LARGE_FILE_DENIED');const h=await fs.open(file,'r');try{same(s,await h.stat());return {h,s};}catch(e){await h.close();throw e;}}
async function read(h,size,offset){const b=Buffer.alloc(size);let n=0;while(n<size){const {bytesRead}=await h.read(b,n,size-n,offset+n);check(bytesRead>0,'LARGE_FILE_TRUNCATED');n+=bytesRead;}return b;}
async function readLargePartAsync(spool,receipt,index,allowed){
  check(allowed()===true,'LARGE_ATTEMPT_FENCED');await direct(spool);
  check(receipt&&typeof receipt.batchId==='string'&&/^large-[a-f0-9]{32}$/.test(receipt.batchId)&&receipt.schemaVersion===1&&receipt.partBytes===PART&&Number.isSafeInteger(receipt.sizeBytes)&&receipt.sizeBytes>16*PART&&receipt.sizeBytes<=MAX&&Array.isArray(receipt.partsSha)&&receipt.partsSha.length===Math.ceil(receipt.sizeBytes/PART)&&Number.isInteger(index)&&index>=0&&index<receipt.partsSha.length,'LARGE_RECEIPT_DENIED');
  const dir=await direct(path.join(spool,receipt.batchId)),saved=await openRegular(path.join(dir,'receipt.json'),LIMIT);
  try{check((await read(saved.h,saved.s.size,0)).equals(Buffer.from(JSON.stringify(receipt))),'LARGE_RECEIPT_MISMATCH');same(saved.s,await saved.h.stat());}finally{await saved.h.close();}
  const file=await openRegular(path.join(dir,'payload.bin'),MAX);
  try{check(file.s.size===receipt.sizeBytes,'LARGE_COPY_MISMATCH');const b=await read(file.h,Math.min(PART,receipt.sizeBytes-index*PART),index*PART);same(file.s,await file.h.stat());check(sha(b)===receipt.partsSha[index],'LARGE_COPY_MISMATCH');check(allowed()===true,'LARGE_ATTEMPT_FENCED');return b;}finally{await file.h.close();}
}
// Exclusive-create lock. No PID/age-based stale takeover; a killed owner leaves
// a blocking journal for offline operator reconciliation, not automatic recovery.
async function withReceiverLock(root,fn){
  await direct(root);const file=path.join(root,LOCK),owner=Buffer.from(JSON.stringify({schemaVersion:1,pid:process.pid,nonce:crypto.randomUUID()}));
  let h;try{h=await fs.open(file,'wx',0o600);}catch(e){if(e.code==='EEXIST')throw Error('LARGE_RECEIVER_LOCK_HELD');throw e;}
  let original;try{await h.writeFile(owner);await h.sync();original=await h.stat();}finally{await h.close();}
  try{return await fn();}finally{
    await direct(root);const current=await openRegular(file,LIMIT);
    try{same(original,current.s);check((await read(current.h,current.s.size,0)).equals(owner),'LARGE_RECEIVER_LOCK_OWNER_UNCERTAIN');same(current.s,await current.h.stat());}finally{await current.h.close();}
    await fs.unlink(file);
  }
}
module.exports={readLargePartAsync,withReceiverLock,LOCK};
