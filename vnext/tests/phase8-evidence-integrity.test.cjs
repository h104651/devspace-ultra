const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..', '..');
const phase8Rel = 'vnext/validation-evidence/logs/phase8';
const phase8Dir = path.join(repoRoot, phase8Rel);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function gitBlobOrNull(spec) {
  try {
    return execFileSync('git', ['cat-file', 'blob', spec], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function main() {
  const manifestLines = fs
    .readFileSync(path.join(phase8Dir, 'evidence-sha256.txt'), 'utf8')
    .trim()
    .split(/\r?\n/);
  assert.equal(manifestLines.length, 17, 'Expected exactly 17 entries in evidence-sha256.txt');

  const integrity = JSON.parse(
    fs.readFileSync(path.join(phase8Dir, 'evidence-integrity-manifest.json'), 'utf8')
  );
  assert.equal(integrity.schemaVersion, 1);
  assert.equal(integrity.totalFiles, 17);
  assert.equal(integrity.files.length, 17);

  const byPath = new Map(integrity.files.map((entry) => [entry.path, entry]));
  const hasBaseCommit = Boolean(gitBlobOrNull(`${integrity.baseCommitSha}:${phase8Rel}/evidence-sha256.txt`));

  if (process.env.DSU_REQUIRE_EVIDENCE_BASE === '1') assert.equal(hasBaseCommit, true, 'Full evidence base history required');

  let verifiedDisk = 0;
  let verifiedGitObject = 0;
  let verifiedBaseReconciliation = 0;

  for (const line of manifestLines) {
    const match = line.trim().match(/^([a-f0-9]{64})\s+(.+)$/);
    assert.ok(match, `Invalid manifest line: ${line}`);
    const [, expectedSha, relPath] = match;
    const diskPath = path.join(phase8Dir, relPath);
    const diskBuf = fs.readFileSync(diskPath);
    const diskSha = sha256(diskBuf);
    assert.equal(diskSha, expectedSha, `Working-tree SHA-256 mismatch for ${relPath}`);
    verifiedDisk++;

    const entry = byPath.get(relPath);
    assert.ok(entry, `Missing integrity manifest entry for ${relPath}`);
    assert.equal(entry.evidenceManifestSha256, expectedSha);
    assert.equal(entry.originalFile.sha256, expectedSha);
    assert.equal(entry.originalFile.bytes, diskBuf.length);

    // Check staged index blob (before commit) or HEAD blob (after commit).
    const idxBuf = gitBlobOrNull(`:${phase8Rel}/${relPath}`);
    const headBuf = gitBlobOrNull(`HEAD:${phase8Rel}/${relPath}`);
    const currentGitBuf = idxBuf || headBuf;
    if (currentGitBuf) {
      assert.equal(sha256(currentGitBuf), expectedSha, `Git blob SHA-256 mismatch for ${relPath}`);
      verifiedGitObject++;
    }

    if (hasBaseCommit) {
      const baseBuf = gitBlobOrNull(`${integrity.baseCommitSha}:${phase8Rel}/${relPath}`);
      assert.ok(baseBuf, `Missing base commit blob for ${relPath}`);
      const baseSha = sha256(baseBuf);
      assert.equal(baseSha, entry.base8373943GitBlob.sha256);
      assert.equal(baseBuf.length, entry.base8373943GitBlob.bytes);
      const stripped = Buffer.from(diskBuf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
      assert.equal(
        stripped.equals(baseBuf),
        entry.base8373943GitBlob.matchesAfterOriginalCrlfToLf,
        `CRLF->LF reconciliation mismatch for ${relPath}`
      );
      assert.equal(stripped.equals(baseBuf), true, `Non-EOL content difference detected for ${relPath}`);
      verifiedBaseReconciliation++;
    }
  }

  if (process.env.DSU_REQUIRE_EVIDENCE_BASE === '1') {
    assert.equal(verifiedGitObject, 17);
    assert.equal(verifiedBaseReconciliation, 17);
  }
  console.log(
    `PHASE8_EVIDENCE_INTEGRITY PASS disk=${verifiedDisk} git=${verifiedGitObject} baseReconciled=${verifiedBaseReconciliation}`
  );
}

main();
