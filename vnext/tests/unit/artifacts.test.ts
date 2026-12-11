import * as assert from 'assert';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { FileArtifactChunkStore, SqliteArtifactChunkStore } from '../../src/storage/artifact-chunks';
import { ArtifactStore } from '../../src/storage/artifact-store';
import { TaskStore } from '../../src/storage/task-store';
import { ArtifactTransferCoordinator } from '../../src/gateway/artifact-transfer-coordinator';
import { LargeArtifactTransferCoordinator } from '../../src/gateway/large-artifact-coordinator';
import { LARGE_ARTIFACT_PART_BYTES as LARGE_PART, bindLargeArtifactOffer } from '../../src/storage/large-artifact-manifest';
import { handleArtifactTransferMessage } from '../../src/gateway/artifact-transfer-protocol';
import { exchangeArtifactRequest, uploadStagedArtifactBatch } from '../../src/local-agent/artifact-uploader';
import { GatewayServer } from '../../src/gateway/server';
import { WebSocket } from 'ws';
import { ArtifactTransferRequest } from '../../src/types/gateway';
import { publishStagedArtifacts, readPublishedStagedArtifact, releasePublishedStagedArtifact } from '../../scripts/staged-artifact-spool';

export async function runArtifactsUnitTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  const testDir = '.devspace-storage-test-artifacts';
  if (fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }

  try {
    const store = new ArtifactStore(testDir, 1024 * 1024); // 1MB max

    // Test 1: Save log artifact
    const art1 = store.saveArtifact('task-100', 'stdout.log', 'line 1\nline 2\nsuccess', 'log');
    assert.strictEqual(art1.name, 'stdout.log');
    assert.strictEqual(art1.type, 'log');
    assert.strictEqual(art1.preview, 'line 1\nline 2\nsuccess');
    assert.ok(art1.sha256.length === 64);
    passed++;

    // Test 2: Read artifact content
    const content = store.readArtifactContent(art1.id);
    assert.ok(content);
    assert.strictEqual(content?.toString('utf-8'), 'line 1\nline 2\nsuccess');
    passed++;

    // Test 3: List task artifacts
    store.saveArtifact('task-100', 'result.json', JSON.stringify({ score: 0.99 }), 'json');
    const taskArts = store.getTaskArtifacts('task-100');
    assert.strictEqual(taskArts.length, 2);
    passed++;

    // Existing download path rejects corrupted bytes, including same-size tampering.
    const corrupted = Buffer.from(content!);
    corrupted[0] ^= 1;
    fs.writeFileSync(art1.storedPath!, corrupted);
    assert.throws(() => store.readArtifactContent(art1.id), /ARTIFACT_PAYLOAD_INTEGRITY_FAILED/);
    fs.writeFileSync(art1.storedPath!, Buffer.alloc(0));
    assert.throws(() => store.getArtifactContent(art1.id), /ARTIFACT_PAYLOAD_INTEGRITY_FAILED/);
    passed++;

    // Verified publication is attempt-bound, atomic and restart-safe.
    const bytes=Buffer.from('verified payload'), sha256=crypto.createHash('sha256').update(bytes).digest('hex');
    const batch={taskId:'task-verified',deviceId:'device-1',sessionId:'session-1',attemptId:'attempt-1',
      batchId:'batch-'+'a'.repeat(32),createdAt:123,files:[{name:'one.bin',sizeBytes:bytes.length,sha256,bytes},
        {name:'two.bin',sizeBytes:bytes.length,sha256,bytes}]};
    let checks=0;
    await assert.rejects(()=>store.publishVerifiedBatch(batch,()=>++checks<3),/ATTEMPT_FENCED/);
    assert.equal(store.getTaskArtifacts(batch.taskId).length,0);
    const restarted=new ArtifactStore(testDir,1024*1024);
    assert.equal(restarted.getTaskArtifacts(batch.taskId).length,0);
    const committed=await restarted.publishVerifiedBatch(batch,()=>true);
    assert.equal(committed.length,2);
    assert.deepStrictEqual(await restarted.publishVerifiedBatch(batch,()=>true),committed);
    await assert.rejects(()=>restarted.publishVerifiedBatch({...batch,files:[batch.files[0]]},()=>true),/PUBLICATION_CONFLICT/);
    const reloaded=new ArtifactStore(testDir,1024*1024);
    assert.equal(reloaded.getTaskArtifacts(batch.taskId).length,2);
    assert.deepStrictEqual(reloaded.getArtifactContent(committed[0].id),bytes);
    await assert.rejects(()=>reloaded.publishVerifiedBatch({...batch,files:[{...batch.files[0],name:'other.bin'},batch.files[1]]},()=>true),/PUBLICATION_CONFLICT/);
    await assert.rejects(()=>reloaded.publishVerifiedBatch({...batch,files:[{...batch.files[0],name:'../unsafe'}]},()=>true),/FILE_DENIED/);
    await assert.rejects(()=>new ArtifactStore(':memory:').publishVerifiedBatch(batch,()=>true),/DURABILITY_UNAVAILABLE/);
    passed++;

    // Durable transfer reservation and restart, exact chunk sizing, immutable retries and final verification.
    const transferRoot=testDir+'/chunks';
    const large=Buffer.alloc(65537, 42);
    const manifest={...batch,batchId:'batch-'+'b'.repeat(32),files:[{name:'chunked.bin',sizeBytes:large.length,sha256:crypto.createHash('sha256').update(large).digest('hex')}]};
    const chunks=new FileArtifactChunkStore(transferRoot);
    const key=chunks.reserve(manifest);
    assert.equal(chunks.reserve(manifest),key);
    assert.throws(()=>chunks.reserve({...manifest,createdAt:124}),/TRANSFER_CONFLICT/);
    assert.throws(()=>chunks.put(key,0,0,large),/TRANSFER_DENIED/);
    chunks.put(key,0,0,large.subarray(0,65536));
    const resumed=new FileArtifactChunkStore(transferRoot);
    assert.throws(()=>resumed.assemble(key),/TRANSFER_INCOMPLETE/);
    resumed.put(key,0,0,large.subarray(0,65536));
    assert.throws(()=>resumed.put(key,0,0,Buffer.alloc(65536,43)),/CHUNK_CONFLICT/);
    resumed.put(key,0,1,large.subarray(65536));
    const assembled=resumed.assemble(key);
    assert.deepStrictEqual(assembled.files[0].bytes,large);
    fs.writeFileSync(transferRoot+'/'+key+'/chunk-0-1.bin',Buffer.from([43]));
    assert.throws(()=>resumed.assemble(key),/PAYLOAD_INTEGRITY_FAILED/);
    fs.writeFileSync(transferRoot+'/'+key+'/chunk-0-1.bin',Buffer.from([42]));
    const published=await restarted.publishVerifiedBatch(resumed.assemble(key),()=>true);
    assert.equal(published.length,1);
    resumed.release(key);
    assert.ok(!fs.existsSync(transferRoot+'/'+key));
    passed++;

    // Native SQLite exercises the same persistent contract (required in Node 22+ CI).
    if (Number(process.versions.node.split('.')[0]) >= 22) {
      const { DatabaseSync } = require('node:sqlite');
      const dbPath=testDir+'/transfers.sqlite';
      let db=new DatabaseSync(dbPath);
      const sql={exec(query: string,...params: any[]) {
        const statement=db.prepare(query);
        return {toArray:()=>statement.all(...params)};
      }};
      // SQLite adapter executes each statement eagerly, matching DO SQL semantics.
      const eager={exec(query: string,...params: any[]) {
        const rows=sql.exec(query,...params).toArray();
        return {toArray:()=>rows};
      }};
      try {
        const a=new SqliteArtifactChunkStore(eager);
        const k=a.reserve(manifest);
        assert.equal(a.reserve(manifest),k);
        a.put(k,0,0,large.subarray(0,65536));
        db.close();
        db=new DatabaseSync(dbPath);
        const b=new SqliteArtifactChunkStore(eager);
        assert.throws(()=>b.assemble(k),/TRANSFER_INCOMPLETE/);
        assert.throws(()=>b.reserve({...manifest,createdAt:124}),/TRANSFER_CONFLICT/);
        assert.throws(()=>b.put(k,0,0,Buffer.alloc(65536,43)),/CHUNK_CONFLICT/);
        b.put(k,0,1,large.subarray(65536));
        assert.deepStrictEqual(b.assemble(k).files[0].bytes,large);
        b.release(k);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM staged_artifact_chunks').get().n,0);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM staged_artifact_transfers').get().n,0);
        console.log('STAGED_ARTIFACT_NATIVE_SQLITE PASS');
        passed++;
      } finally { db.close(); }
    }

    // Coordinator requires trusted approval and live ownership and gates legacy completion.
    const coordRoot=testDir+'/coordinator', deviceId='device-fixture',sessionId='session-fixture',policyRevision='a'.repeat(32);
    let tasks=new TaskStore(coordRoot);
    let artifactStorage=new ArtifactStore(coordRoot);
    let chunkStorage=new FileArtifactChunkStore(coordRoot+'/chunks');
    let allowed=true;
    let coordinator=new ArtifactTransferCoordinator(tasks,chunkStorage,artifactStorage,()=>allowed);
    const task=tasks.createTask({backend:'local',capability:'local:build_project',targetDeviceId:deviceId,
      payload:{projectId:'fixture'},metadata:{executionAdmission:{sessionId,policyRevision},artifactTransfer:{approved:['injected.bin']}}});
    assert.equal(task.metadata?.artifactTransfer,undefined);
    tasks.configureArtifactTransfer(task.taskId,['result.bin']);
    assert.equal(tasks.claimTaskById(task.taskId,deviceId,60000,sessionId,policyRevision),undefined);
    assert.ok(tasks.claimTaskById(task.taskId,deviceId,60000,sessionId,policyRevision,true));
    assert.ok(tasks.acknowledgeTask(task.taskId,deviceId,sessionId));
    assert.ok(tasks.startTask(task.taskId,deviceId,sessionId));
    const identity={taskId:task.taskId,deviceId,sessionId,policyRevision,attemptId:task.activeAttemptId!};
    const files=[{name:'result.bin',sizeBytes:large.length,sha256:crypto.createHash('sha256').update(large).digest('hex')}];
    assert.equal(tasks.completeTask(task.taskId,{exitCode:0},deviceId,sessionId),false);
    assert.throws(()=>coordinator.begin({...identity,attemptId:'wrong'},manifest.batchId,files),/ATTEMPT_FENCED/);
    assert.throws(()=>coordinator.begin({...identity,policyRevision:'b'.repeat(32)},manifest.batchId,files),/ATTEMPT_FENCED/);
    assert.throws(()=>coordinator.begin(identity,manifest.batchId,[{...files[0],name:'other.bin'}]),/ADMISSION_DENIED/);
    const transfer=coordinator.begin(identity,manifest.batchId,files);
    assert.equal(coordinator.begin(identity,manifest.batchId,files),transfer);
    assert.throws(()=>coordinator.begin(identity,'batch-'+'c'.repeat(32),files),/TRANSFER_CONFLICT/);
    assert.throws(()=>coordinator.put(identity,transfer,0,0,'!!!!'),/ENCODING_DENIED/);
    coordinator.put(identity,transfer,0,0,large.subarray(0,65536).toString('base64'));
    await assert.rejects(()=>coordinator.finish(identity,transfer),/TRANSFER_INCOMPLETE/);
    assert.equal(tasks.getTask(task.taskId)?.status,'running');
    tasks=new TaskStore(coordRoot);
    artifactStorage=new ArtifactStore(coordRoot);
    chunkStorage=new FileArtifactChunkStore(coordRoot+'/chunks');
    coordinator=new ArtifactTransferCoordinator(tasks,chunkStorage,artifactStorage,()=>allowed);
    allowed=false;
    assert.throws(()=>coordinator.put(identity,transfer,0,1,large.subarray(65536).toString('base64')),/ATTEMPT_FENCED/);
    allowed=true;
    coordinator.put(identity,transfer,0,1,large.subarray(65536).toString('base64'));
    const provisional=await artifactStorage.publishVerifiedBatch(chunkStorage.assemble(transfer),()=>true);
    assert.equal(tasks.isArtifactVisible(task.taskId,provisional[0].id),false);
    assert.equal(tasks.isArtifactVisible(task.taskId,'art-legacy'),true);
    assert.equal(tasks.isArtifactVisible('missing-task',provisional[0].id),false);
    assert.equal(tasks.completeTask(task.taskId,{exitCode:0},deviceId,sessionId),false);
    const done=await coordinator.finish(identity,transfer);
    assert.equal(tasks.isArtifactVisible(task.taskId,provisional[0].id),true);
    assert.equal(tasks.isArtifactVisible(task.taskId,'art-staged-'+'d'.repeat(64)+'-00'),false);
    assert.equal(done.cleanupPending,false);
    assert.equal((await coordinator.finish(identity,transfer)).cleanupPending,false);
    assert.equal(tasks.getTask(task.taskId)?.status,'succeeded');
    assert.deepStrictEqual(artifactStorage.getArtifactContent(done.receipt.artifactIds[0]),large);
    assert.equal(new TaskStore(coordRoot).getTask(task.taskId)?.metadata?.artifactTransfer.receipt.key,transfer);
    assert.throws(()=>coordinator.begin(identity,manifest.batchId,files),/ATTEMPT_FENCED/);
    console.log('STAGED_ARTIFACT_COORDINATOR PASS');
    passed++;

    // Real TaskStore and filesystem receiver integration. Not a wire or R2 test.
    {
      const largeRoot=testDir+'/large-coordinator', receiveRoot=largeRoot+'/incoming';
      fs.mkdirSync(receiveRoot,{recursive:true});
      const {LargeArtifactReceiver}=require('../../scripts/large-artifact-receiver.cjs');
      let largeTasks=new TaskStore(largeRoot);
      const t=largeTasks.createTask({backend:'local',capability:'local:build_project',targetDeviceId:deviceId,
        payload:{projectId:'fixture'},metadata:{executionAdmission:{sessionId,policyRevision},artifactTransfer:{mode:'large-v1',approved:['injected.apk']}}});
      assert.equal(t.metadata?.artifactTransfer,undefined);
      assert.throws(()=>largeTasks.configureLargeArtifactTransfer(t.taskId,'../bad.apk',20*LARGE_PART),/ADMISSION_DENIED/);
      largeTasks.configureLargeArtifactTransfer(t.taskId,'fixture.apk',20*LARGE_PART);
      assert.equal(largeTasks.claimTaskById(t.taskId,deviceId,60000,sessionId,policyRevision,true),undefined);
      assert.equal(largeTasks.claimTask(deviceId,['local:build_project'],60000,sessionId,true,policyRevision,true),undefined);
      assert.ok(largeTasks.claimTaskById(t.taskId,deviceId,60000,sessionId,policyRevision,true,true));
      assert.ok(largeTasks.acknowledgeTask(t.taskId,deviceId,sessionId));
      assert.ok(largeTasks.startTask(t.taskId,deviceId,sessionId));
      const owner={taskId:t.taskId,deviceId,sessionId,policyRevision,attemptId:t.activeAttemptId!};
      const part=(i:number)=>i===17?Buffer.from('tail'):Buffer.alloc(LARGE_PART,i);
      const hash=crypto.createHash('sha256'),partsSha=[];
      for(let i=0;i<=17;i++){const b=part(i);hash.update(b);partsSha.push(crypto.createHash('sha256').update(b).digest('hex'));}
      const offer={batchId:'large-'+'e'.repeat(32),name:'fixture.apk',sizeBytes:17*LARGE_PART+4,sha256:hash.digest('hex'),partsSha};
      let live=true;
      let lc=new LargeArtifactTransferCoordinator(largeTasks,new LargeArtifactReceiver(fs.realpathSync(receiveRoot)),()=>live);
      const socket=()=>true;
      await assert.rejects(lc.begin({...owner,policyRevision:'b'.repeat(32)},offer,socket),/ATTEMPT_FENCED/);
      await assert.rejects(lc.begin(owner,{...offer,name:'other.apk'},socket),/ADMISSION_DENIED/);
      await assert.rejects(lc.begin(owner,{...offer,sizeBytes:21*LARGE_PART,partsSha:Array(21).fill(offer.sha256)},socket),/ADMISSION_DENIED/);
      await assert.rejects(lc.begin(owner,{...offer,deviceId:'spoof'} as any,socket),/MANIFEST_DENIED/);
      const smallManifest={taskId:t.taskId,deviceId,sessionId,attemptId:owner.attemptId,batchId:'batch-'+'f'.repeat(32),createdAt:t.createdAt,
        files:[{name:'fixture.apk',sizeBytes:4,sha256:offer.sha256}]};
      assert.throws(()=>largeTasks.bindArtifactTransfer(owner,smallManifest),/ADMISSION_DENIED/);
      const begun=await lc.begin(owner,offer,socket);
      assert.equal(begun.missing.length,18);
      assert.equal(largeTasks.getTask(t.taskId)?.metadata?.artifactTransfer.key,begun.key);
      await assert.rejects(lc.begin(owner,{...offer,batchId:'large-'+'f'.repeat(32)},socket),/TRANSFER_CONFLICT/);
      await lc.put(owner,begun.key,0,part(0),socket);
      largeTasks=new TaskStore(largeRoot);
      lc=new LargeArtifactTransferCoordinator(largeTasks,new LargeArtifactReceiver(fs.realpathSync(receiveRoot)),()=>live);
      assert.deepStrictEqual(largeTasks.getBoundLargeArtifactManifest(owner,begun.key),bindLargeArtifactOffer(owner,offer));
      assert.equal((await lc.begin(owner,offer,socket)).missing.length,17);
      live=false;
      await assert.rejects(lc.put(owner,begun.key,1,part(1),socket),/ATTEMPT_FENCED/);
      live=true;
      await assert.rejects(lc.verifyLocal(owner,begun.key,socket),/INCOMPLETE/);
      for(let i=1;i<=17;i++)await lc.put(owner,begun.key,i,part(i),socket);
      const receipt=await lc.verifyLocal(owner,begun.key,socket);
      assert.equal(receipt.status,'verified-local-only');assert.equal(receipt.sha256,offer.sha256);
      assert.equal(largeTasks.completeTask(t.taskId,{exitCode:0},deviceId,sessionId),false);
      assert.equal(largeTasks.getVerifiedArtifactReceipt(owner,begun.key),undefined);
      assert.equal(new TaskStore(largeRoot).getTask(t.taskId)?.status,'running');
      console.log('LARGE_ARTIFACT_REAL_TASKSTORE_RESERVATION PASS');
      passed++;
    }

    // Real Node WebSocket route, durable coordinator, protected spool and uploader.
    const wireRoot=testDir+'/wire';
    const gateway=new GatewayServer({port:0,host:'127.0.0.1',storageDir:wireRoot,masterSecret:'artifact-test-secret',kaggleMockMode:true,enableStagedArtifactTransfer:true,stagedToolchainRules:[
      {actorId:'wire-client',targetDeviceId:'artifact-wire-device',projectId:'fixture',profileId:'npm_build',approvedArtifacts:['result.bin']},
      {actorId:'wire-client',targetDeviceId:'other-wire-device',projectId:'fixture',profileId:'npm_build',approvedArtifacts:['result.bin']}
    ]});
    let socket: WebSocket | undefined;
    try {
      await gateway.start();
      const dev=gateway.authManager.registerDevice('Artifact Wire Fixture','windows',['local:execute:build'],'artifact-wire-device');
      const work=wireRoot+'/work',spool=wireRoot+'/spool';
      fs.mkdirSync(work,{recursive:true});fs.mkdirSync(spool,{recursive:true});
      fs.writeFileSync(work+'/result.bin',large);
      const spoolReceipt=publishStagedArtifacts(require('path').resolve(work),require('path').resolve(spool),'fixture','npm_build',['result.bin'],['result.bin']);
      const upload={batchId:spoolReceipt.batchId,files:spoolReceipt.files.map((file,index)=>({name:file.path,sizeBytes:file.sizeBytes,sha256:file.sha256,
        bytes:readPublishedStagedArtifact(require('path').resolve(spool),spoolReceipt,index)}))};
      socket=new WebSocket('ws://127.0.0.1:'+(gateway.httpServer.address() as any).port+'/ws/agent');
      await new Promise<void>((resolve,reject)=>{socket!.once('open',resolve);socket!.once('error',reject);});
      const message=async (value:any,type:string):Promise<any>=>new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>{socket!.off('message',listener);reject(new Error('wire fixture timeout '+type));},5000);
        const listener=(data:any)=>{const reply=JSON.parse(data.toString());if(reply.type!==type)return;
          clearTimeout(timeout);socket!.off('message',listener);resolve(reply);};
        socket!.on('message',listener);socket!.send(JSON.stringify(value));
      });
      const session=await message({type:'AGENT_REGISTER',messageId:'register',timestamp:Date.now(),deviceId:dev.deviceId,name:'fixture',
        platform:'windows',capabilities:['local:build_project'],token:dev.token,supportsAttemptFencing:true,supportsArtifactTransfer:true,
        executionPolicyRevision:policyRevision},'AGENT_REGISTERED');
      assert.equal(session.supportsArtifactTransfer,true);
      gateway.authManager.registerDevice('Other Fixture','windows',['local:execute:build'],'other-wire-device');
      const scopes=['mcp:access','tasks:submit','tasks:read','local:execute:build'];
      const token=gateway.authManager.generateToken('wire-client','client',scopes).token;
      const generic=gateway.authManager.generateToken('wire-client','client',['admin']).token;
      const wrong=gateway.authManager.generateToken('wrong-client','client',scopes).token;
      const mcp=async(name:string,args:any,bearer=token)=>{
        const response=await fetch('http://127.0.0.1:'+(gateway.httpServer.address() as any).port+'/mcp',{
          method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+bearer},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
        return await response.json() as any;
      };
      const input={targetDeviceId:dev.deviceId,clientRequestId:'wire-build-1',projectId:'fixture',profileId:'npm_build'};
      const tool='local_staged_toolchain';
      assert.match(JSON.stringify(await mcp(tool,input,generic)),/AUTH_FORBIDDEN/);
      assert.match(JSON.stringify(await mcp(tool,input,wrong)),/STAGED_TOOLCHAIN_POLICY_DENIED/);
      assert.match(JSON.stringify(await mcp(tool,{...input,approvedArtifacts:['injected.bin']})),/STAGED_TOOLCHAIN_REQUEST_DENIED/);
      assert.match(JSON.stringify(await mcp(tool,{...input,targetDeviceId:'other-wire-device'})),/EXECUTION_TARGET_NOT_ELIGIBLE/);
      assert.match(JSON.stringify(await mcp('remote_task_submit',{backend:'local',capability:'local:build_project',payload:{projectId:'fixture',profileId:'npm_build'},targetDeviceId:dev.deviceId})),/STAGED_TOOLCHAIN_DEDICATED_ROUTE_REQUIRED/);
      const parsed=JSON.parse((await mcp(tool,input)).result.content[0].text);
      const wireTask=gateway.taskStore.getTask(parsed.taskId)!;
      assert.equal(parsed.isReplay,false);
      assert.deepStrictEqual(wireTask.metadata?.artifactTransfer.approved,['result.bin']);
      assert.equal(wireTask.retryPolicy.maxRetries,0);
      assert.equal(JSON.parse((await mcp(tool,input)).result.content[0].text).isReplay,true);
      assert.equal(new TaskStore(wireRoot).getTask(wireTask.taskId)?.metadata?.stagedAdmission.actorId,'wire-client');
      assert.equal(new TaskStore(wireRoot).claimTaskById(wireTask.taskId,dev.deviceId,60000,session.sessionId,policyRevision,true),undefined);
      assert.equal(gateway.taskStore.claimTaskById(wireTask.taskId,'other-wire-device',60000,session.sessionId,policyRevision,true),undefined);
      assert.match(JSON.stringify(await mcp('remote_task_status',{taskId:wireTask.taskId},generic)),/AUTH_FORBIDDEN/);
      console.log('STAGED_TOOLCHAIN_MCP_NODE_ADMISSION PASS');
      const assigned=await message({type:'TASK_CLAIM_POLL',messageId:'poll',timestamp:Date.now(),deviceId:dev.deviceId,
        supportedCapabilities:['local:build_project'],executionPolicyRevision:policyRevision},'TASK_ASSIGNED');
      const claimed=assigned.task;
      assert.equal(claimed.taskId,wireTask.taskId);
      const common={taskId:claimed.taskId,attemptId:claimed.activeAttemptId};
      socket.send(JSON.stringify({type:'TASK_ACK',messageId:'ack',timestamp:Date.now(),deviceId:dev.deviceId,...common}));
      socket.send(JSON.stringify({type:'TASK_PROGRESS',messageId:'progress',timestamp:Date.now(),deviceId:dev.deviceId,stage:'RUNNING',...common}));
      const denied=await message({type:'TASK_COMPLETE',messageId:'premature',timestamp:Date.now(),deviceId:dev.deviceId,result:{exitCode:0},...common},'ERROR');
      assert.equal(denied.error,'TASK_COMPLETION_DENIED');
      const send=(request:ArtifactTransferRequest)=>exchangeArtifactRequest(socket!,request,()=>socket!.readyState===WebSocket.OPEN,undefined,2000);
      const spoof=await send({type:'ARTIFACT_BEGIN',messageId:'spoof',...common,batchId:upload.batchId,files,deviceId:'other'} as any);
      assert.equal(spoof.ok,false);
      let finish:ArtifactTransferRequest|undefined;
      const final=await uploadStagedArtifactBatch(claimed,upload,async request=>{
        if(request.type==='ARTIFACT_FINISH')finish=request;
        const ack=await send(request);
        if(request.type==='ARTIFACT_CHUNK')assert.deepStrictEqual(await send(request),ack);
        return ack;
      },()=>socket!.readyState===WebSocket.OPEN);
      assert.equal(gateway.taskStore.getTask(claimed.taskId)?.status,'succeeded');
      assert.deepStrictEqual(gateway.artifactStore.getArtifactContent(final.artifactIds![0]),large);
      const repeated=await send(finish!);
      assert.equal(repeated.ok,true);assert.deepStrictEqual(repeated.artifactIds,final.artifactIds);
      assert.equal(repeated.cleanupPending,false);
      const invalid=await send({...finish!,attemptId:'other'} as ArtifactTransferRequest);
      assert.equal(invalid.ok,false);
      assert.equal(gateway.artifactStore.getTaskArtifacts(claimed.taskId).length,1);
      const proof={taskId:claimed.taskId,deviceId:dev.deviceId,sessionId:session.sessionId,attemptId:claimed.activeAttemptId,key:final.key!,artifactIds:final.artifactIds!};
      assert.throws(()=>releasePublishedStagedArtifact(require('path').resolve(spool),spoolReceipt,{...proof,key:'0'.repeat(64)}),/ACK_DENIED/);
      assert.equal(fs.existsSync(spool+'/'+spoolReceipt.batchId),true);
      releasePublishedStagedArtifact(require('path').resolve(spool),spoolReceipt,proof);
      assert.equal(fs.existsSync(spool+'/'+spoolReceipt.batchId),false);
      console.log('STAGED_ARTIFACT_NODE_WEBSOCKET PASS');
      passed++;
    } finally {
      socket?.terminate();
      await gateway.stop();
    }

    // Test 4: Oversized artifact rejection
    const bigBuffer = Buffer.alloc(2 * 1024 * 1024); // 2MB
    assert.throws(() => {
      store.saveArtifact('task-100', 'huge.bin', bigBuffer, 'binary');
    }, /ARTIFACT_SIZE_EXCEEDED/);
    passed++;
  } catch (err: any) {
    console.error('Artifacts test failed:', err);
    failed++;
  } finally {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  }

  return { passed, failed };
}
