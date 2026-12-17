// Local-only streaming candidate. Caller holds an exclusive workspace writer
// fence after confirmed job drain and owns a separate protected spool ACL.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const PART=1024*1024,MAX=512*PART,QUOTA=2*1024*PART,RECEIPT_MAX=65536;
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
function requireOk(v,code){if(!v)throw Error(code);}
function direct(dir){requireOk(path.isAbsolute(dir)&&fs.lstatSync(dir).isDirectory()&&!fs.lstatSync(dir).isSymbolicLink()&&path.relative(dir,fs.realpathSync(dir))==='','LARGE_ROOT_DENIED');return dir;}
function inside(a,b){const r=path.relative(a,b);return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));}
function openRegular(file,max){
  const s=fs.lstatSync(file);requireOk(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.size<=max&&path.relative(file,fs.realpathSync(file))==='','LARGE_FILE_DENIED');
  const fd=fs.openSync(file,'r');try{same(s,fs.fstatSync(fd));return {fd,s};}catch(e){fs.closeSync(fd);throw e;}
}
function same(a,b){requireOk(a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs&&b.nlink===1,'LARGE_FILE_CHANGED');}
function read(fd,size,offset){const b=Buffer.alloc(size);let n=0;while(n<size){const k=fs.readSync(fd,b,n,size-n,offset+n);requireOk(k>0,'LARGE_FILE_TRUNCATED');n+=k;}return b;}
function writeNew(file,b){const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,b);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function checkQuota(root,incoming){let total=incoming,count=0;for(const entry of fs.readdirSync(root)){
  requireOk(++count<16&&/^large-[a-f0-9]{32}$/.test(entry),'LARGE_SPOOL_LAYOUT');const dir=direct(path.join(root,entry));
  for(const name of fs.readdirSync(dir)){requireOk(['payload.bin','receipt.json','receipt.tmp','ack.json'].includes(name),'LARGE_SPOOL_LAYOUT');const {fd,s}=openRegular(path.join(dir,name),name==='payload.bin'?MAX:RECEIPT_MAX);fs.closeSync(fd);total+=s.size;requireOk(total<=QUOTA,'LARGE_SPOOL_QUOTA');}
}requireOk(total<=QUOTA,'LARGE_SPOOL_QUOTA');}
function publishLarge(work,spool,relative,approved,allowed){
  direct(work);direct(spool);requireOk(!inside(work,spool)&&!inside(spool,work),'LARGE_ROOT_DENIED');
  requireOk(typeof relative==='string'&&relative.length<=240&&approved===relative&&/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/.test(relative)&&!relative.split('/').some(p=>p.endsWith('.')||/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p)),'LARGE_PATH_DENIED');
  let source=work;const parts=relative.split('/');for(const p of parts.slice(0,-1))source=direct(path.join(source,p));source=path.join(source,parts.at(-1));
  requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');const {fd,s}=openRegular(source,MAX);
  try{
    requireOk(s.size>16*PART,'LARGE_SIZE_DENIED');checkQuota(spool,s.size+RECEIPT_MAX);
    const batchId='large-'+crypto.randomBytes(16).toString('hex'),dir=path.join(spool,batchId);fs.mkdirSync(dir,{mode:0o700});
    const dest=path.join(dir,'payload.bin'),out=fs.openSync(dest,'wx',0o600),digest=crypto.createHash('sha256'),partsSha=[];
    try{for(let offset=0;offset<s.size;offset+=PART){requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');const b=read(fd,Math.min(PART,s.size-offset),offset);digest.update(b);partsSha.push(hash(b));fs.writeFileSync(out,b);}fs.fsyncSync(out);}finally{fs.closeSync(out);}
    same(s,fs.fstatSync(fd));same(s,fs.lstatSync(source));
    const receipt={schemaVersion:1,batchId,path:relative,sizeBytes:s.size,sha256:digest.digest('hex'),partBytes:PART,partsSha};
    const check=openRegular(dest,MAX);try{requireOk(check.s.size===s.size,'LARGE_COPY_MISMATCH');const verify=crypto.createHash('sha256');for(let i=0;i<partsSha.length;i++){requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');const b=read(check.fd,Math.min(PART,s.size-i*PART),i*PART);requireOk(hash(b)===partsSha[i],'LARGE_COPY_MISMATCH');verify.update(b);}same(check.s,fs.fstatSync(check.fd));requireOk(verify.digest('hex')===receipt.sha256,'LARGE_COPY_MISMATCH');}finally{fs.closeSync(check.fd);}
    requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');const bytes=Buffer.from(JSON.stringify(receipt));requireOk(bytes.length<=RECEIPT_MAX,'LARGE_RECEIPT_DENIED');writeNew(path.join(dir,'receipt.tmp'),bytes);fs.renameSync(path.join(dir,'receipt.tmp'),path.join(dir,'receipt.json'));return receipt;
  }finally{fs.closeSync(fd);}
}
function readLargePart(spool,receipt,index,allowed){
  direct(spool);requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');requireOk(receipt&&/^large-[a-f0-9]{32}$/.test(receipt.batchId)&&receipt.schemaVersion===1&&receipt.partBytes===PART&&Number.isSafeInteger(receipt.sizeBytes)&&receipt.sizeBytes>16*PART&&receipt.sizeBytes<=MAX&&Array.isArray(receipt.partsSha)&&receipt.partsSha.length===Math.ceil(receipt.sizeBytes/PART)&&Number.isInteger(index)&&index>=0&&index<receipt.partsSha.length,'LARGE_RECEIPT_DENIED');
  const dir=direct(path.join(spool,receipt.batchId)),saved=openRegular(path.join(dir,'receipt.json'),RECEIPT_MAX);
  try{requireOk(read(saved.fd,saved.s.size,0).equals(Buffer.from(JSON.stringify(receipt))),'LARGE_RECEIPT_MISMATCH');same(saved.s,fs.fstatSync(saved.fd));}finally{fs.closeSync(saved.fd);}
  const file=openRegular(path.join(dir,'payload.bin'),MAX);try{requireOk(file.s.size===receipt.sizeBytes,'LARGE_COPY_MISMATCH');const b=read(file.fd,Math.min(PART,receipt.sizeBytes-index*PART),index*PART);same(file.s,fs.fstatSync(file.fd));requireOk(hash(b)===receipt.partsSha[index],'LARGE_COPY_MISMATCH');requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');return b;}finally{fs.closeSync(file.fd);}
}
function releaseLargeSpool(spool,receipt,proof){
  direct(spool);requireOk(receipt&&/^large-[a-f0-9]{32}$/.test(receipt.batchId),'LARGE_RECEIPT_DENIED');
  const dir=path.join(spool,receipt.batchId);
  if(!fs.existsSync(dir))return false;
  const realDir=direct(dir);
  const expected=new Set(['payload.bin','receipt.json','ack.json']);
  const entries=fs.readdirSync(realDir);
  requireOk(entries.every(name=>expected.has(name)),'LARGE_SPOOL_LAYOUT');
  if(proof){
    const tuple=[proof.taskId,proof.deviceId,proof.sessionId,proof.attemptId,proof.policyRevision];
    requireOk(tuple.every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id)),'LARGE_SPOOL_ACK_DENIED');
    const expectedKey=hash(Buffer.from(JSON.stringify([...tuple,receipt.batchId])));
    requireOk(proof.key===expectedKey&&Array.isArray(proof.artifactIds)&&proof.artifactIds.length===1&&proof.artifactIds[0]==='art-large-'+expectedKey,'LARGE_SPOOL_ACK_DENIED');
    const ackPath=path.join(realDir,'ack.json');
    const encoded=Buffer.from(JSON.stringify({taskId:proof.taskId,deviceId:proof.deviceId,sessionId:proof.sessionId,attemptId:proof.attemptId,policyRevision:proof.policyRevision,key:expectedKey,artifactIds:proof.artifactIds}),'utf8');
    if(!entries.includes('ack.json'))writeNew(ackPath,encoded);
    const saved=openRegular(ackPath,RECEIPT_MAX);try{requireOk(read(saved.fd,saved.s.size,0).equals(encoded),'LARGE_SPOOL_ACK_DENIED');}finally{fs.closeSync(saved.fd);}
  }
  if(fs.existsSync(path.join(realDir,'payload.bin')))fs.unlinkSync(path.join(realDir,'payload.bin'));
  if(fs.existsSync(path.join(realDir,'receipt.json')))fs.unlinkSync(path.join(realDir,'receipt.json'));
  if(fs.existsSync(path.join(realDir,'ack.json')))fs.unlinkSync(path.join(realDir,'ack.json'));
  fs.rmdirSync(realDir);
  return true;
}
async function readAsync(fh,size,offset){
  const b=Buffer.alloc(size);let n=0;
  while(n<size){const r=await fh.read(b,n,size-n,offset+n);requireOk(r.bytesRead>0,'LARGE_FILE_TRUNCATED');n+=r.bytesRead;}
  return b;
}
async function writeAllAsync(fh,b,offset){
  let n=0;while(n<b.length){const r=await fh.write(b,n,b.length-n,offset+n);requireOk(r.bytesWritten>0,'LARGE_WRITE_FAILED');n+=r.bytesWritten;}
}
async function publishLargeAsync(work,spool,relative,approved,allowed){
  direct(work);direct(spool);requireOk(!inside(work,spool)&&!inside(spool,work),'LARGE_ROOT_DENIED');
  requireOk(typeof relative==='string'&&relative.length<=240&&approved===relative&&/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/.test(relative)&&!relative.split('/').some(p=>p.endsWith('.')||/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p)),'LARGE_PATH_DENIED');
  let source=work;const parts=relative.split('/');for(const p of parts.slice(0,-1))source=direct(path.join(source,p));source=path.join(source,parts.at(-1));
  requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');
  const s=await fs.promises.lstat(source);
  const sourceChecks={regular:s.isFile(),notSymlink:!s.isSymbolicLink(),singleLink:s.nlink===1,bounded:s.size<=MAX,canonical:false};
  // Preserve original short-circuit: never resolve a known link/nonregular
  // path or a disallowed hardlink solely to collect diagnostics.
  if(sourceChecks.regular&&sourceChecks.notSymlink&&sourceChecks.singleLink&&sourceChecks.bounded)
    sourceChecks.canonical=path.relative(source,await fs.promises.realpath(source))==='';
  if(!Object.values(sourceChecks).every(Boolean)){
    // Preserve the stable public error code. Expose only non-sensitive
    // booleans to the protected diagnostic log, not source path or bytes.
    const error=Error('LARGE_FILE_DENIED');
    error.sourceChecks=Object.freeze(sourceChecks);
    throw error;
  }
  const fh=await fs.promises.open(source,'r');
  try{
    same(s,await fh.stat());
    requireOk(s.size>16*PART,'LARGE_SIZE_DENIED');checkQuota(spool,s.size+RECEIPT_MAX);
    const batchId='large-'+crypto.randomBytes(16).toString('hex'),dir=path.join(spool,batchId);
    await fs.promises.mkdir(dir,{mode:0o700});
    const dest=path.join(dir,'payload.bin'),out=await fs.promises.open(dest,'wx',0o600),digest=crypto.createHash('sha256'),partsSha=[];
    try{
      for(let offset=0;offset<s.size;offset+=PART){
        requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');
        const b=await readAsync(fh,Math.min(PART,s.size-offset),offset);
        digest.update(b);partsSha.push(hash(b));
        await writeAllAsync(out,b,offset);
        await new Promise(r=>setImmediate(r));
      }
      await out.sync();
    }finally{await out.close();}
    same(s,await fh.stat());same(s,await fs.promises.lstat(source));
    const receipt={schemaVersion:1,batchId,path:relative,sizeBytes:s.size,sha256:digest.digest('hex'),partBytes:PART,partsSha};
    const cs=await fs.promises.lstat(dest);requireOk(cs.isFile()&&!cs.isSymbolicLink()&&cs.nlink===1&&cs.size===s.size,'LARGE_COPY_MISMATCH');
    const check=await fs.promises.open(dest,'r');
    try{
      same(cs,await check.stat());
      const verify=crypto.createHash('sha256');
      for(let i=0;i<partsSha.length;i++){
        requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');
        const b=await readAsync(check,Math.min(PART,s.size-i*PART),i*PART);
        requireOk(hash(b)===partsSha[i],'LARGE_COPY_MISMATCH');
        verify.update(b);
        await new Promise(r=>setImmediate(r));
      }
      same(cs,await check.stat());
      requireOk(verify.digest('hex')===receipt.sha256,'LARGE_COPY_MISMATCH');
    }finally{await check.close();}
    requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');
    const bytes=Buffer.from(JSON.stringify(receipt));requireOk(bytes.length<=RECEIPT_MAX,'LARGE_RECEIPT_DENIED');
    writeNew(path.join(dir,'receipt.tmp'),bytes);
    await fs.promises.rename(path.join(dir,'receipt.tmp'),path.join(dir,'receipt.json'));
    return receipt;
  }finally{await fh.close();}
}
async function readLargePartAsync(spool,receipt,index,allowed){
  direct(spool);requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');
  requireOk(receipt&&/^large-[a-f0-9]{32}$/.test(receipt.batchId)&&receipt.schemaVersion===1&&receipt.partBytes===PART&&Number.isSafeInteger(receipt.sizeBytes)&&receipt.sizeBytes>16*PART&&receipt.sizeBytes<=MAX&&Array.isArray(receipt.partsSha)&&receipt.partsSha.length===Math.ceil(receipt.sizeBytes/PART)&&Number.isInteger(index)&&index>=0&&index<receipt.partsSha.length,'LARGE_RECEIPT_DENIED');
  const dir=direct(path.join(spool,receipt.batchId));
  const rf=await fs.promises.open(path.join(dir,'receipt.json'),'r');
  try{const rs=await rf.stat();requireOk(rs.isFile()&&rs.size<=RECEIPT_MAX,'LARGE_RECEIPT_MISMATCH');const rb=await readAsync(rf,rs.size,0);requireOk(rb.equals(Buffer.from(JSON.stringify(receipt))),'LARGE_RECEIPT_MISMATCH');}finally{await rf.close();}
  const pf=await fs.promises.open(path.join(dir,'payload.bin'),'r');
  try{
    const ps=await pf.stat();requireOk(ps.isFile()&&!ps.isSymbolicLink()&&ps.nlink===1&&ps.size===receipt.sizeBytes,'LARGE_COPY_MISMATCH');
    const b=await readAsync(pf,Math.min(PART,receipt.sizeBytes-index*PART),index*PART);
    same(ps,await pf.stat());requireOk(hash(b)===receipt.partsSha[index],'LARGE_COPY_MISMATCH');requireOk(allowed()===true,'LARGE_ATTEMPT_FENCED');
    return b;
  }finally{await pf.close();}
}
module.exports={publishLarge,readLargePart,publishLargeAsync,readLargePartAsync,releaseLargeSpool,PART};
