import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { collectStagedArtifactManifest } from './staged-artifact-manifest';

export interface StagedArtifactReceipt {
  batchId:string;
  projectId:string;
  profileId:string;
  files:{path:string;sizeBytes:number;sha256:string;blob:string}[];
}
function directDirectory(dir:string):string {
  if(!path.isAbsolute(dir)||!fs.lstatSync(dir).isDirectory()||fs.lstatSync(dir).isSymbolicLink()||
     path.relative(path.resolve(dir),fs.realpathSync(dir))!=='') throw new Error('ARTIFACT_SPOOL_ROOT_DENIED');
  return fs.realpathSync(dir);
}
function within(root:string,file:string):boolean {
  const r=path.relative(root,file);
  return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));
}
function directRegular(file:string,max:number):Buffer {
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>max||
     path.relative(file,fs.realpathSync(file))!=='') throw new Error('ARTIFACT_SPOOL_FILE_DENIED');
  const fd=fs.openSync(file,'r');
  try {
    const before=fs.fstatSync(fd);
    if(before.ino!==stat.ino||before.dev!==stat.dev||before.size!==stat.size||before.nlink!==1)
      throw new Error('ARTIFACT_SPOOL_FILE_CHANGED');
    const bytes=Buffer.alloc(before.size);
    let offset=0;
    while(offset<bytes.length) {
      const n=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);
      if(n===0) throw new Error('ARTIFACT_SPOOL_FILE_CHANGED');
      offset+=n;
    }
    const after=fs.fstatSync(fd);
    if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.nlink!==1)
      throw new Error('ARTIFACT_SPOOL_FILE_CHANGED');
    return bytes;
  } finally {fs.closeSync(fd);}
}
function writeNew(file:string,bytes:Buffer):void {
  const fd=fs.openSync(file,'wx',0o600);
  try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
}
const digest=(bytes:Buffer)=>crypto.createHash('sha256').update(bytes).digest('hex');
function checkQuota(spool:string,incoming:number):void {
  let total=0,batches=0;
  const dirs=fs.opendirSync(spool);
  try {
    let entry:fs.Dirent|null;
    while((entry=dirs.readSync())!==null) {
      if(++batches>=128||!entry.isDirectory()||!/^batch-[a-f0-9]{32}$/.test(entry.name))
        throw new Error('ARTIFACT_SPOOL_QUOTA_OR_LAYOUT_DENIED');
      const dir=directDirectory(path.join(spool,entry.name));
      const files=fs.opendirSync(dir);
      let count=0;
      try {
        let item:fs.Dirent|null;
        while((item=files.readSync())!==null) {
          const file=path.join(dir,item.name), stat=fs.lstatSync(file);
          if(++count>34||!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||
             !/^(?:blob-[0-9]{2}|receipt\.json(?:\.tmp)?|ack\.json)$/.test(item.name))
            throw new Error('ARTIFACT_SPOOL_QUOTA_OR_LAYOUT_DENIED');
          total+=stat.size;
          if(total+incoming>256*1024*1024) throw new Error('ARTIFACT_SPOOL_QUOTA_EXCEEDED');
        }
      } finally {files.closeSync();}
    }
  } finally {dirs.closeSync();}
  if(total+incoming>256*1024*1024) throw new Error('ARTIFACT_SPOOL_QUOTA_EXCEEDED');
}
// A protected local spool, not an HTTP upload or an MCP download endpoint.
// Caller holds the shared durable writer fence through capture and publication.
// The operator must keep the spool ACL outside the child identity and provide
// exclusive access. Interrupted batches without receipt.json are unpublished.
export function publishStagedArtifacts(workRoot:string,spoolRoot:string,projectId:string,profileId:string,
  requested:readonly string[],approved:readonly string[]):StagedArtifactReceipt {
  if(!/^[a-z0-9_.-]{1,128}$/.test(projectId)||!/^[a-z][a-z0-9_]{1,63}$/.test(profileId))
    throw new Error('ARTIFACT_SPOOL_ID_DENIED');
  const work=directDirectory(workRoot),spool=directDirectory(spoolRoot);
  if(within(work,spool)||within(spool,work)) throw new Error('ARTIFACT_SPOOL_ROOT_DENIED');
  const manifest=collectStagedArtifactManifest(work,requested,approved);
  checkQuota(spool,manifest.reduce((sum,item)=>sum+item.sizeBytes,65536));
  const batchId='batch-'+crypto.randomBytes(16).toString('hex');
  const batch=path.join(spool,batchId);
  fs.mkdirSync(batch,{mode:0o700});
  const files=manifest.map((item,index)=>{
    const bytes=directRegular(path.join(work,...item.path.split('/')),16*1024*1024);
    if(bytes.length!==item.sizeBytes||digest(bytes)!==item.sha256) throw new Error('ARTIFACT_SPOOL_SOURCE_CHANGED');
    const blob='blob-'+String(index).padStart(2,'0');
    const dest=path.join(batch,blob);
    writeNew(dest,bytes);
    const check=directRegular(dest,16*1024*1024);
    if(check.length!==item.sizeBytes||digest(check)!==item.sha256) throw new Error('ARTIFACT_SPOOL_COPY_MISMATCH');
    return {...item,blob};
  });
  const receipt={batchId,projectId,profileId,files};
  const bytes=Buffer.from(JSON.stringify(receipt),'utf8');
  if(bytes.length>65536) throw new Error('ARTIFACT_SPOOL_RECEIPT_DENIED');
  const temporary=path.join(batch,'receipt.json.tmp'),committed=path.join(batch,'receipt.json');
  writeNew(temporary,bytes);
  fs.renameSync(temporary,committed);
  if(!directRegular(committed,65536).equals(bytes)) throw new Error('ARTIFACT_SPOOL_RECEIPT_UNCERTAIN');
  // fsync each file and publish receipt last. Do not claim power-loss
  // durability on Windows or automatic recovery of an incomplete batch.
  return receipt;
}
export function readPublishedStagedArtifact(spoolRoot:string,receipt:StagedArtifactReceipt,index:number):Buffer {
  const spool=directDirectory(spoolRoot);
  if(!receipt||!/^batch-[a-f0-9]{32}$/.test(receipt.batchId)||!Number.isInteger(index)||index<0||index>=receipt.files.length||receipt.files.length>32)
    throw new Error('ARTIFACT_SPOOL_RECEIPT_DENIED');
  const batch=directDirectory(path.join(spool,receipt.batchId));
  const saved=directRegular(path.join(batch,'receipt.json'),65536);
  if(!saved.equals(Buffer.from(JSON.stringify(receipt),'utf8'))) throw new Error('ARTIFACT_SPOOL_RECEIPT_MISMATCH');
  const item=receipt.files[index],blob='blob-'+String(index).padStart(2,'0');
  if(item.blob!==blob||!Number.isInteger(item.sizeBytes)||item.sizeBytes<0||item.sizeBytes>16*1024*1024||
     !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error('ARTIFACT_SPOOL_RECEIPT_DENIED');
  const bytes=directRegular(path.join(batch,blob),16*1024*1024);
  if(bytes.length!==item.sizeBytes||digest(bytes)!==item.sha256) throw new Error('ARTIFACT_SPOOL_COPY_MISMATCH');
  return bytes;
}

// Only the trusted host invokes this after the uploader validates the
// authenticated terminal ACK. No server-supplied path is ever used.
// Preserve a fsynced ACK marker before deleting bytes. If cleanup is
// interrupted, leave the protected batch for explicit reconciliation.
export function releasePublishedStagedArtifact(spoolRoot:string,receipt:StagedArtifactReceipt,proof:{
  taskId:string;deviceId:string;sessionId:string;attemptId:string;key:string;artifactIds:readonly string[]
}):void {
  const tuple=[proof?.taskId,proof?.deviceId,proof?.sessionId,proof?.attemptId];
  if(!tuple.every(id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id))||
     !receipt||!/^batch-[a-f0-9]{32}$/.test(receipt.batchId)||!Array.isArray(receipt.files)||
     receipt.files.length<1||receipt.files.length>32) throw new Error('ARTIFACT_SPOOL_ACK_DENIED');
  const key=digest(Buffer.from(JSON.stringify([...tuple,receipt.batchId])));
  if(proof.key!==key||!Array.isArray(proof.artifactIds)||proof.artifactIds.length!==receipt.files.length||
     !proof.artifactIds.every((id,i)=>id==='art-staged-'+key+'-'+String(i).padStart(2,'0')))
    throw new Error('ARTIFACT_SPOOL_ACK_DENIED');
  const spool=directDirectory(spoolRoot),batch=directDirectory(path.join(spool,receipt.batchId));
  for(let i=0;i<receipt.files.length;i++)readPublishedStagedArtifact(spool,receipt,i);
  const expected=new Set(['receipt.json',...receipt.files.map(file=>file.blob),'ack.json']);
  const entries=fs.readdirSync(batch);
  if(entries.some(name=>!expected.has(name))||entries.length<expected.size-1||entries.length>expected.size)
    throw new Error('ARTIFACT_SPOOL_LAYOUT_DENIED');
  const ackPath=path.join(batch,'ack.json');
  const encoded=Buffer.from(JSON.stringify({taskId:proof.taskId,deviceId:proof.deviceId,sessionId:proof.sessionId,
    attemptId:proof.attemptId,key,artifactIds:proof.artifactIds}),'utf8');
  if(!entries.includes('ack.json'))writeNew(ackPath,encoded);
  if(!directRegular(ackPath,65536).equals(encoded))throw new Error('ARTIFACT_SPOOL_ACK_DENIED');
  // All data and the marker were independently checked inside the protected root.
  // Remove the marker last; do not recursively follow untrusted entries.
  for(const item of receipt.files)fs.unlinkSync(path.join(batch,item.blob));
  fs.unlinkSync(path.join(batch,'receipt.json'));
  fs.unlinkSync(ackPath);
  fs.rmdirSync(batch);
}
