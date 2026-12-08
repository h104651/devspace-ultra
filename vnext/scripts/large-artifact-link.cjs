// Local-only protocol simulation. Never registers a Gateway message or commits a task.
const crypto=require('node:crypto'),path=require('node:path');
const {PART}=require('./large-artifact-spool.cjs');
const {readLargePartAsync}=require('./large-artifact-io.cjs');
const check=(v,e)=>{if(!v)throw Error(e)};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const exact=(v,keys)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function identity(v){check(v&&[v.taskId,v.deviceId,v.sessionId,v.attemptId].every(id)&&typeof v.policyRevision==='string'&&/^[a-f0-9]{32}$/.test(v.policyRevision),'LARGE_IDENTITY_DENIED');return Object.freeze({taskId:v.taskId,deviceId:v.deviceId,sessionId:v.sessionId,attemptId:v.attemptId,policyRevision:v.policyRevision});}
function approvedManifest(ctx,receipt,approvedPath){
  check(receipt&&receipt.path===approvedPath&&typeof approvedPath==='string'&&receipt.schemaVersion===1&&receipt.partBytes===PART&&typeof receipt.batchId==='string'&&/^large-[a-f0-9]{32}$/.test(receipt.batchId)&&Number.isSafeInteger(receipt.sizeBytes)&&receipt.sizeBytes>16*PART&&receipt.sizeBytes<=512*PART&&sha(receipt.sha256)&&Array.isArray(receipt.partsSha)&&receipt.partsSha.length===Math.ceil(receipt.sizeBytes/PART)&&receipt.partsSha.every(sha),'LARGE_APPROVAL_DENIED');
  const {taskId,deviceId,sessionId,attemptId,policyRevision}=ctx;
  return {taskId,deviceId,sessionId,attemptId,policyRevision,batchId:receipt.batchId,name:path.posix.basename(approvedPath),sizeBytes:receipt.sizeBytes,sha256:receipt.sha256,partsSha:[...receipt.partsSha]};
}
const transferKey=m=>hash(JSON.stringify([m.taskId,m.deviceId,m.sessionId,m.attemptId,m.policyRevision,m.batchId]));
// The trusted adapter is configured with one exact manifest and current authority.
// The simulated wire never supplies device, session, policy revision, or source path.
function makeLocalEndpoint(receiver,context,expectedReceipt,approvedPath,isLive){
  const ctx=identity(context),m=approvedManifest(ctx,expectedReceipt,approvedPath),key=transferKey(m);
  const allowed=async actual=>JSON.stringify(actual)===JSON.stringify(m)&&await isLive(ctx)===true;
  return async req=>{
    check(req&&id(req.messageId)&&req.taskId===ctx.taskId&&req.attemptId===ctx.attemptId&&req.key===key&&await isLive(ctx)===true,'LARGE_ATTEMPT_FENCED');
    const common=['type','messageId','taskId','attemptId','key'];let result;
    if(req.type==='LARGE_LOCAL_BEGIN'){
      check(exact(req,common),'LARGE_PROTOCOL_DENIED');check(await receiver.begin(m,allowed)===key,'LARGE_KEY_DENIED');result={missing:await receiver.missing(key,allowed)};
    }else if(req.type==='LARGE_LOCAL_PART'){
      check(exact(req,[...common,'index','bytes'])&&req.bytes instanceof Uint8Array&&req.bytes.byteLength<=PART,'LARGE_PROTOCOL_DENIED');await receiver.put(key,req.index,req.bytes,allowed);result={index:req.index};
    }else if(req.type==='LARGE_LOCAL_FINISH'){
      check(exact(req,common),'LARGE_PROTOCOL_DENIED');result={receipt:await receiver.finish(key,allowed)};
    }else throw Error('LARGE_PROTOCOL_DENIED');
    check(await isLive(ctx)===true,'LARGE_ATTEMPT_FENCED');
    return {type:'LARGE_LOCAL_ACK',messageId:req.messageId,taskId:ctx.taskId,attemptId:ctx.attemptId,key,...result};
  };
}
async function uploadLocal(spool,receipt,context,approvedPath,exchange,isLive){
  const ctx=identity(context),m=approvedManifest(ctx,receipt,approvedPath),key=transferKey(m);
  // Freeze the caller's receipt view and verify it against the protected spool
  // before sending BEGIN, including on a fully resumed transfer.
  const snapshot=JSON.parse(JSON.stringify(receipt));
  const alive=()=>isLive(ctx)===true;
  await readLargePartAsync(spool,snapshot,0,alive);
  const send=async(type,extra={},replyKeys=[])=>{
    const req={type,messageId:crypto.randomUUID(),taskId:ctx.taskId,attemptId:ctx.attemptId,key,...extra};
    check(alive(),'LARGE_ATTEMPT_FENCED');const ack=await exchange(req);check(alive(),'LARGE_ATTEMPT_FENCED');
    check(exact(ack,['type','messageId','taskId','attemptId','key',...replyKeys])&&ack.type==='LARGE_LOCAL_ACK'&&ack.messageId===req.messageId&&ack.taskId===ctx.taskId&&ack.attemptId===ctx.attemptId&&ack.key===key,'LARGE_ACK_DENIED');return ack;
  };
  const begin=await send('LARGE_LOCAL_BEGIN',{},['missing']);
  check(Array.isArray(begin.missing)&&begin.missing.length<=m.partsSha.length&&begin.missing.every((i,n,a)=>Number.isInteger(i)&&i>=0&&i<m.partsSha.length&&(n===0||i>a[n-1])),'LARGE_MISSING_DENIED');
  for(const index of begin.missing){
    const bytes=await readLargePartAsync(spool,snapshot,index,alive);const ack=await send('LARGE_LOCAL_PART',{index,bytes},['index']);check(ack.index===index,'LARGE_ACK_DENIED');
  }
  const {receipt:done}=await send('LARGE_LOCAL_FINISH',{},['receipt']);
  check(exact(done,['key','sizeBytes','sha256','status'])&&done.key===key&&done.sizeBytes===m.sizeBytes&&done.sha256===m.sha256&&done.status==='verified-local-only','LARGE_TERMINAL_RECEIPT_DENIED');
  // Local verification is not a durable task receipt. Retain source/spool always.
  return done;
}
module.exports={makeLocalEndpoint,uploadLocal};
