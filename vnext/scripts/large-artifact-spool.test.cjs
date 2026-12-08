const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {publishLarge,readLargePart,PART}=require('./large-artifact-spool.cjs');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsu-large-')),work=path.join(root,'work'),spool=path.join(root,'spool');fs.mkdirSync(work);fs.mkdirSync(spool);
let passed=0;function test(fn){fn();passed++;}
try{
  const name='fixture.apk',source=path.join(work,name),fd=fs.openSync(source,'wx'),digest=crypto.createHash('sha256');
  try{for(let i=0;i<20;i++){const b=Buffer.alloc(PART,i);fs.writeFileSync(fd,b);digest.update(b);}const b=Buffer.from('tail');fs.writeFileSync(fd,b);digest.update(b);}finally{fs.closeSync(fd);}
  const expected=digest.digest('hex'),yes=()=>true,publish=()=>publishLarge(work,spool,name,name,yes);let r;
  test(()=>{r=publish();assert.equal(r.sha256,expected);assert.equal(r.sizeBytes,20*PART+4);assert.equal(r.partsSha.length,21);});
  test(()=>{const h=crypto.createHash('sha256');for(let i=0;i<21;i++)h.update(readLargePart(spool,r,i,yes));assert.equal(h.digest('hex'),expected);});
  test(()=>assert.deepEqual(readLargePart(spool,r,20,yes),Buffer.from('tail')));
  test(()=>assert.deepEqual(readLargePart(spool,r,3,yes),Buffer.alloc(PART,3)));
  test(()=>assert.throws(()=>readLargePart(spool,r,21,yes),/RECEIPT_DENIED/));
  test(()=>assert.throws(()=>readLargePart(spool,{...r,sha256:'0'.repeat(64)},0,yes),/RECEIPT_MISMATCH/));
  test(()=>assert.throws(()=>readLargePart(spool,r,0,()=>false),/FENCED/));
  test(()=>assert.throws(()=>publishLarge(work,spool,name,'other.apk',yes),/PATH_DENIED/));
  test(()=>assert.throws(()=>publishLarge(work,spool,'../fixture.apk','../fixture.apk',yes),/PATH_DENIED/));
  test(()=>assert.throws(()=>publishLarge(work,work,name,name,yes),/ROOT_DENIED/));
  test(()=>{let calls=0;assert.throws(()=>publishLarge(work,spool,name,name,()=>++calls<4),/FENCED/);const partial=fs.readdirSync(spool).filter(n=>n!==r.batchId);assert.equal(partial.length,1);assert.equal(fs.existsSync(path.join(spool,partial[0],'receipt.json')),false);});
  test(()=>{fs.writeFileSync(source,'changed');assert.deepEqual(readLargePart(spool,r,1,yes),Buffer.alloc(PART,1));});
  test(()=>assert.throws(publish,/SIZE_DENIED/));
  test(()=>{const f=fs.openSync(path.join(spool,r.batchId,'payload.bin'),'r+');try{fs.writeSync(f,Buffer.from([255]),0,1,0);}finally{fs.closeSync(f);}assert.throws(()=>readLargePart(spool,r,0,yes),/COPY_MISMATCH/);});
  console.log('LARGE_ARTIFACT_SPOOL PASS',passed,'actual bytes',r.sizeBytes);
}finally{fs.rmSync(root,{recursive:true,force:true});}
