import * as assert from 'assert';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { FileArtifactChunkStore, SqliteArtifactChunkStore } from '../../src/storage/artifact-chunks';
import { ArtifactStore } from '../../src/storage/artifact-store';
import { TaskStore } from '../../src/storage/task-store';
import { ArtifactTransferCoordinator } from '../../src/gateway/artifact-transfer-coordinator';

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
    assert.equal(tasks.getTask(task.taskId)?.status,'succeeded');
    assert.deepStrictEqual(artifactStorage.getArtifactContent(done.receipt.artifactIds[0]),large);
    assert.equal(new TaskStore(coordRoot).getTask(task.taskId)?.metadata?.artifactTransfer.receipt.key,transfer);
    assert.throws(()=>coordinator.begin(identity,manifest.batchId,files),/ATTEMPT_FENCED/);
    console.log('STAGED_ARTIFACT_COORDINATOR PASS');
    passed++;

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
