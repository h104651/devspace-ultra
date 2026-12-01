import * as assert from 'assert';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { FileArtifactChunkStore } from '../../src/storage/artifact-chunks';
import { ArtifactStore } from '../../src/storage/artifact-store';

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
