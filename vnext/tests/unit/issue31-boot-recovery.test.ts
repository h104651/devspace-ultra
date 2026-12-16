import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const bootIdentityMod = require(path.resolve(__dirname, '../../scripts/windows/windows-boot-identity.js'));
const monitorMod = require(path.resolve(__dirname, '../../scripts/windows/monitor-agent-health.js'));
const ipcSecurityMod = require(path.resolve(__dirname, '../../scripts/windows/ipc-security.js'));
const {
  FILETIME_REGEX,
  parseBoundedRecordId,
  parseStrictSmallUint,
  isValidFileTimeString,
  parseSingleEventXml,
  computeBootEpochFingerprint,
  validateBootIdentitySchema,
  verifyConfirmedNewBoot,
  hashCommandLine,
  probeWindowsBootIdentity,
  probeSelfProcessIdentity,
  classifyProcessIdentity
} = bootIdentityMod;

function makeBootIdentity(overrides: Record<string, any> = {}) {
  const base: Record<string, any> = {
    schemaVersion: 1,
    platform: 'win32',
    arch: 'arm64',
    kernelBootRecordId: 200000,
    kernelStartTimeUtc: '2026-12-01T00:00:00.0000000Z',
    kernelBootMode: 0,
    kernelBootTypeRecordId: 200008,
    kernelBootType: 0,
    eventLogStartRecordId: 199990,
    prefetchBootId: 50,
    ...overrides
  };
  if (overrides.bootEpochFingerprint === undefined) {
    base.bootEpochFingerprint = computeBootEpochFingerprint(base);
  } else {
    base.bootEpochFingerprint = overrides.bootEpochFingerprint;
  }
  return base;
}

export async function runIssue31BootRecoveryUnitTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  function test(name: string, fn: () => void) {
    try {
      fn();
      passed++;
    } catch (err) {
      console.error(`Issue31 Unit Test FAILED (${name}):`, err);
      failed++;
    }
  }

  // 1. Strict 64-bit FILETIME string validation (never lose precision in Number)
  test('64-bit FILETIME precision preserved as exact string', () => {
    const exact = '134408435672828936';
    assert.strictEqual(isValidFileTimeString(exact), true);
    assert.notStrictEqual(String(Number(exact)), exact, 'JS Number loses precision on 64-bit FILETIME');
    assert.strictEqual(isValidFileTimeString('12345'), false);
    assert.strictEqual(isValidFileTimeString('0134408435672828936'), false);
    assert.strictEqual(isValidFileTimeString(134408435672828936 as any), false);
    assert.ok(FILETIME_REGEX.test(exact));
  });

  // 2. Bounded decimal EventRecordID and strict small uint parsing
  test('Bounded decimal EventRecordID and BootType strict parsing', () => {
    const p1 = parseBoundedRecordId('202444');
    assert.strictEqual(p1.value, 202444);
    assert.strictEqual(p1.raw, '202444');
    assert.strictEqual(parseBoundedRecordId('0'), null);
    assert.strictEqual(parseBoundedRecordId('-5'), null);
    assert.strictEqual(parseBoundedRecordId('00123'), null);
    assert.strictEqual(parseBoundedRecordId('18446744073709551616'), null); // > 2^64-1
    const big = parseBoundedRecordId('18446744073709551615');
    assert.strictEqual(big.raw, '18446744073709551615');

    // Empty string must NEVER coerce to 0 (unlike Number('') === 0)
    assert.strictEqual(parseStrictSmallUint(''), null);
    assert.strictEqual(parseStrictSmallUint('   '), null);
    assert.strictEqual(parseStrictSmallUint(undefined), null);
    assert.strictEqual(parseStrictSmallUint('0'), 0);
    assert.strictEqual(parseStrictSmallUint('2'), 2);
    assert.strictEqual(parseStrictSmallUint('-1'), null);
  });

  // 3. Strict Event XML source, provider, EventID, channel validation
  test('Strict Event XML parser rejects wrong provider/channel/multi-event', () => {
    const validEl = "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='EventLog'/><EventID Qualifiers='32768'>6005</EventID><TimeCreated SystemTime='2026-12-03T09:40:19.9799963Z'/><EventRecordID>202434</EventRecordID><Channel>System</Channel></System></Event>";
    const parsed = parseSingleEventXml(validEl, 'EventLog', 6005);
    assert.strictEqual(parsed.recordId, 202434);
    assert.strictEqual(parsed.eventId, 6005);

    const wrongProvider = validEl.replace("Name='EventLog'", "Name='FakeProvider'");
    assert.throws(() => parseSingleEventXml(wrongProvider, 'EventLog', 6005), /Provider mismatch/);

    const wrongChannel = validEl.replace('<Channel>System</Channel>', '<Channel>Application</Channel>');
    assert.throws(() => parseSingleEventXml(wrongChannel, 'EventLog', 6005), /channel must be System/);

    assert.throws(() => parseSingleEventXml(validEl + validEl, 'EventLog', 6005), /Expected single <Event>/);
  });

  // 4. Fingerprint recomputation & schema validation
  test('Schema validation recomputes fingerprint and rejects Fast Startup / Hibernate', () => {
    const cold = makeBootIdentity();
    assert.strictEqual(validateBootIdentitySchema(cold, { requireBootTypeZero: true }).valid, true);

    const forgedFp = { ...cold, kernelBootRecordId: 200001 }; // fingerprint no longer matches!
    assert.strictEqual(validateBootIdentitySchema(forgedFp, { requireBootTypeZero: true }).valid, false);

    const fastStartup = makeBootIdentity({ kernelBootType: 1 });
    assert.strictEqual(validateBootIdentitySchema(fastStartup, { requireBootTypeZero: true }).valid, false);

    const hibernate = makeBootIdentity({ kernelBootType: 2 });
    assert.strictEqual(validateBootIdentitySchema(hibernate, { requireBootTypeZero: true }).valid, false);

    const missingBootType = makeBootIdentity({ kernelBootType: null });
    assert.strictEqual(validateBootIdentitySchema(missingBootType, { requireBootTypeZero: true }).valid, false);
  });

  // 5. Boot transition verification: new boot, same boot, sleep, log clear, missing anchor, NTP immunity
  test('verifyConfirmedNewBoot enforces monotonicity, anchor continuity, and clear-log rejection', () => {
    const boot1 = makeBootIdentity({
      kernelBootRecordId: 200000,
      eventLogStartRecordId: 199990,
      kernelBootTypeRecordId: 200008,
      kernelStartTimeUtc: '2026-12-01T00:00:00.0000000Z',
      prefetchBootId: 50
    });
    const boot2 = makeBootIdentity({
      kernelBootRecordId: 202444,
      eventLogStartRecordId: 202434,
      kernelBootTypeRecordId: 202452,
      kernelStartTimeUtc: '2026-12-03T09:39:59.3555894Z',
      prefetchBootId: 51
    });

    assert.strictEqual(
      verifyConfirmedNewBoot(boot1, boot2, { checkPriorAnchorContinuity: () => ({ ok: true }) }).confirmedNewBoot,
      true
    );

    // Same boot / sleep resume
    assert.strictEqual(
      verifyConfirmedNewBoot(boot1, boot1, { checkPriorAnchorContinuity: () => ({ ok: true }) }).confirmedNewBoot,
      false
    );

    // Only kernelBootRecordId advanced while eventLogStartRecordId did not advance -> rejected!
    const partialAdvance = makeBootIdentity({
      kernelBootRecordId: 202444,
      eventLogStartRecordId: 199990,
      kernelBootTypeRecordId: 202452,
      kernelStartTimeUtc: '2026-12-03T09:39:59.3555894Z',
      prefetchBootId: 51
    });
    assert.strictEqual(
      verifyConfirmedNewBoot(boot1, partialAdvance, { checkPriorAnchorContinuity: () => ({ ok: true }) }).confirmedNewBoot,
      false
    );

    // Fast Startup BootType=1 -> fail closed!
    const fastBoot2 = makeBootIdentity({
      kernelBootRecordId: 202444,
      eventLogStartRecordId: 202434,
      kernelBootTypeRecordId: 202452,
      kernelBootType: 1,
      kernelStartTimeUtc: '2026-12-03T09:39:59.3555894Z',
      prefetchBootId: 51
    });
    assert.strictEqual(
      verifyConfirmedNewBoot(boot1, fastBoot2, { checkPriorAnchorContinuity: () => ({ ok: true }) }).confirmedNewBoot,
      false
    );

    // Prefetch BootId regression -> fail closed!
    const prefetchRegress = makeBootIdentity({
      kernelBootRecordId: 202444,
      eventLogStartRecordId: 202434,
      kernelBootTypeRecordId: 202452,
      kernelStartTimeUtc: '2026-12-03T09:39:59.3555894Z',
      prefetchBootId: 49
    });
    assert.strictEqual(
      verifyConfirmedNewBoot(boot1, prefetchRegress, { checkPriorAnchorContinuity: () => ({ ok: true }) }).confirmedNewBoot,
      false
    );

    // Event Log cleared / missing anchor -> fail closed!
    assert.strictEqual(
      verifyConfirmedNewBoot(boot1, boot2, { checkPriorAnchorContinuity: () => ({ ok: false, reason: 'EVENT_LOG_CLEARED_SINCE_PREVIOUS_BOOT' }) }).confirmedNewBoot,
      false
    );
    assert.strictEqual(
      verifyConfirmedNewBoot(boot1, boot2, { checkPriorAnchorContinuity: () => ({ ok: false, reason: 'BOOT_ANCHOR_MISSING_OR_LOG_CLEARED' }) }).confirmedNewBoot,
      false
    );
  });

  // 6. Process creation identity & PID reuse vs indeterminate fail-closed
  test('classifyProcessIdentity never treats same creationFileTime or indeterminate as PID reuse', () => {
    const cmdHash = hashCommandLine('node.exe agent-daemon.js');
    const expected = {
      pid: 4242,
      creationFileTime: '134408435672828936',
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      commandLineHash: cmdHash
    };

    assert.strictEqual(
      classifyProcessIdentity(expected, { status: 'FOUND', ...expected }).status,
      'SAME_PROCESS_STILL_ALIVE'
    );
    // Same creationFileTime with mismatched metadata -> INDETERMINATE, NEVER PID_REUSED!
    assert.strictEqual(
      classifyProcessIdentity(expected, {
        status: 'FOUND',
        pid: 4242,
        creationFileTime: '134408435672828936',
        executablePath: 'C:\\Windows\\System32\\svchost.exe',
        commandLineHash: cmdHash
      }).status,
      'INDETERMINATE'
    );
    // Different 64-bit FILETIME (even differing by 1 tick in lowest digit!) -> PID_REUSED_BY_UNRELATED_PROCESS
    assert.strictEqual(
      classifyProcessIdentity(expected, {
        status: 'FOUND',
        pid: 4242,
        creationFileTime: '134408435672828937',
        executablePath: 'C:\\Windows\\System32\\notepad.exe',
        commandLineHash: hashCommandLine('notepad.exe')
      }).status,
      'PID_REUSED_BY_UNRELATED_PROCESS'
    );
    assert.strictEqual(
      classifyProcessIdentity(expected, { status: 'ABSENT' }).status,
      'PROCESS_ABSENT'
    );
    assert.strictEqual(
      classifyProcessIdentity(expected, { status: 'INDETERMINATE', reason: 'ACCESS_DENIED' }).status,
      'INDETERMINATE'
    );
  });

  // 7. Health monitor distinguishes RECOVERY_PENDING_GATEWAY vs FAIL_CLOSED
  test('Monitor distinguishes RECOVERY_PENDING_GATEWAY (PENDING) from FAIL_CLOSED (ALERT)', () => {
    const ctx = { deviceId: 'dev-1', configDir: path.resolve('cfg'), releaseDir: path.resolve('rel') };
    const now = 2_000_000;
    const pendingRes = monitorMod.classifyHealth({
      ok: false,
      error: 'CONTROL_NOT_FOUND: dev-1',
      recoveryDiagnostic: { state: 'RECOVERY_PENDING_GATEWAY', reason: 'AWAITING_GATEWAY_PREFLIGHT' }
    }, ctx, true, undefined, now);
    assert.strictEqual(pendingRes.phase, 'PENDING');
    assert.strictEqual(pendingRes.reason, 'RECOVERY_PENDING_GATEWAY');

    const failClosedRes = monitorMod.classifyHealth({
      ok: false,
      error: 'CONTROL_NOT_FOUND: dev-1',
      recoveryDiagnostic: { state: 'FAIL_CLOSED', reason: 'UNRESOLVED_MUTATION_AUDIT_REQUIRED' }
    }, ctx, true, undefined, now);
    assert.strictEqual(failClosedRes.phase, 'ALERT');
    assert.strictEqual(failClosedRes.reason, 'UNRESOLVED_MUTATION_AUDIT_REQUIRED');
  });

  // 8. Native Windows verification on win32
  if (process.platform === 'win32') {
    test('Native Windows boot identity & 64-bit self process creationFileTime', () => {
      const cur = probeWindowsBootIdentity();
      assert.strictEqual(validateBootIdentitySchema(cur, { requireBootTypeZero: true }).valid, true);
      assert.strictEqual(cur.kernelBootType, 0);
      assert.strictEqual(cur.kernelBootMode, 0);

      const self = probeSelfProcessIdentity();
      assert.strictEqual(self.pid, process.pid);
      assert.strictEqual(isValidFileTimeString(self.creationFileTime), true);
      assert.strictEqual(
        classifyProcessIdentity(self, { status: 'FOUND', ...self }).status,
        'SAME_PROCESS_STILL_ALIVE'
      );

      // Verify same-boot rejection against self
      assert.strictEqual(verifyConfirmedNewBoot(cur, cur).confirmedNewBoot, false);

      // If host System log has >=2 Kernel-General 12 events, verify real prior anchor continuity!
      const kgTwo = execFileSync(
        'wevtutil.exe',
        ['qe', 'System', "/q:*[System[(Provider[@Name='Microsoft-Windows-Kernel-General'] and EventID=12)]]", '/c:2', '/rd:true', '/f:xml'],
        { encoding: 'utf8', windowsHide: true, timeout: 10000 }
      );
      const events = kgTwo.match(/<Event(?:\s+[^>]*)?>[\s\S]*?<\/Event>/g) || [];
      if (events.length === 2) {
        const olderKg = parseSingleEventXml(events[1], 'Microsoft-Windows-Kernel-General', 12);
        const olderRecStr = String(olderKg.recordId);
        const olderElXml = execFileSync(
          'wevtutil.exe',
          ['qe', 'System', `/q:*[System[(Provider[@Name='EventLog'] and EventID=6005 and EventRecordID<${cur.eventLogStartRecordId})]]`, '/c:1', '/rd:true', '/f:xml'],
          { encoding: 'utf8', windowsHide: true, timeout: 10000 }
        );
        const olderKbXml = execFileSync(
          'wevtutil.exe',
          ['qe', 'System', `/q:*[System[(Provider[@Name='Microsoft-Windows-Kernel-Boot'] and EventID=27 and EventRecordID<${cur.kernelBootTypeRecordId})]]`, '/c:1', '/rd:true', '/f:xml'],
          { encoding: 'utf8', windowsHide: true, timeout: 10000 }
        );
        if (olderElXml.includes('<Event') && olderKbXml.includes('<Event')) {
          const olderEl = parseSingleEventXml(olderElXml, 'EventLog', 6005);
          const olderKb = parseSingleEventXml(olderKbXml, 'Microsoft-Windows-Kernel-Boot', 27);
          if (BigInt(olderRecStr) < BigInt(cur.kernelBootRecordId) &&
              BigInt(olderEl.recordId) < BigInt(cur.eventLogStartRecordId) &&
              BigInt(olderKb.recordId) < BigInt(cur.kernelBootTypeRecordId)) {
            const prevReal = makeBootIdentity({
              kernelBootRecordId: olderKg.recordId,
              kernelStartTimeUtc: olderKg.data.StartTime,
              kernelBootMode: Number(olderKg.data.BootMode),
              kernelBootTypeRecordId: olderKb.recordId,
              kernelBootType: Number(olderKb.data.BootType),
              eventLogStartRecordId: olderEl.recordId,
              prefetchBootId: cur.prefetchBootId !== null ? Math.max(0, cur.prefetchBootId - 1) : null
            });
            const ver = verifyConfirmedNewBoot(prevReal, cur);
            assert.strictEqual(ver.confirmedNewBoot, true, `Expected real prior boot anchor to verify, got: ${ver.reason}`);
          }
        }
      }
    });
  }

  // 9. Opt-in bounded Windows atomicJson rename sharing retry + fail-closed invariants
  test('atomicJson defaults to single rename and opt-in Windows rename retry enforces guards, monotonic budget, and fail-closed errors', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsu-atomic-unit-'));
    try {
      const target = path.join(tmpDir, 'control.json');
      fs.writeFileSync(target, JSON.stringify({ seq: 0 }), 'utf8');

      // 9a. Default atomicJson does NOT retry even on transient Windows EPERM
      let defaultCalls = 0;
      assert.throws(() => {
        ipcSecurityMod.atomicJson(target, { seq: 99 }, {
          retryDelaysMs: [1, 1, 1],
          renameSync: () => {
            defaultCalls++;
            const err: any = new Error('EPERM: no opt-in');
            err.code = 'EPERM';
            err.errno = -4048;
            err.syscall = 'rename';
            throw err;
          }
        });
      }, /EPERM/);
      assert.strictEqual(defaultCalls, 1, 'Default atomicJson must perform a single atomic rename without retry');
      assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 0);
      assert.strictEqual(fs.readdirSync(tmpDir).filter(f => f.endsWith('.tmp')).length, 0, 'No leftover .tmp files');

      // 9b. Opt-in windowsRenameRetry MUST require a guard callback
      assert.throws(() => {
        ipcSecurityMod.atomicJson(target, { seq: 98 }, { windowsRenameRetry: true });
      }, /IPC_RETRY_GUARD_REQUIRED/);
      assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 0);

      // 9c. Opt-in transient EPERM/EBUSY on win32 recovers within bounded attempts
      let calls = 0;
      let guardCount = 0;
      ipcSecurityMod.atomicJson(target, { seq: 1 }, {
        windowsRenameRetry: true,
        retryDelaysMs: [1, 1, 1],
        beforeRenameAttempt: () => { guardCount++; },
        renameSync: (src: string, dst: string) => {
          calls++;
          if (process.platform === 'win32' && calls <= 2) {
            const err: any = new Error('EPERM: transient sharing');
            err.code = calls === 1 ? 'EPERM' : 'EBUSY';
            err.errno = -4048;
            err.syscall = 'rename';
            throw err;
          }
          fs.renameSync(src, dst);
        }
      });
      assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 1);
      if (process.platform === 'win32') {
        assert.strictEqual(calls, 3);
        assert.strictEqual(guardCount, 5); // 1 initial + 2 retries * (pre-sleep + post-sleep)
      }

      // 9d. Non-transient error (e.g. EXDEV) NEVER retries even when opted in
      let nonTransientCalls = 0;
      assert.throws(() => {
        ipcSecurityMod.atomicJson(target, { seq: 2 }, {
          windowsRenameRetry: true,
          retryDelaysMs: [1, 1, 1],
          beforeRenameAttempt: () => {},
          renameSync: () => {
            nonTransientCalls++;
            const err: any = new Error('EXDEV');
            err.code = 'EXDEV';
            err.syscall = 'rename';
            throw err;
          }
        });
      }, /EXDEV/);
      assert.strictEqual(nonTransientCalls, 1, 'Non-transient errors must fail immediately without retry');
      assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 1);

      // 9e. Persistent EPERM exhausts bounded retries and fails closed without leaking .tmp
      let persistentCalls = 0;
      assert.throws(() => {
        ipcSecurityMod.atomicJson(target, { seq: 3 }, {
          windowsRenameRetry: true,
          retryDelaysMs: [1, 1],
          beforeRenameAttempt: () => {},
          renameSync: () => {
            persistentCalls++;
            const err: any = new Error('EPERM: persistent');
            err.code = 'EPERM';
            err.errno = -4048;
            err.syscall = 'rename';
            throw err;
          }
        });
      }, /EPERM/);
      if (process.platform === 'win32') {
        assert.strictEqual(persistentCalls, 3, 'Must cap at 1 initial + 2 retries');
      }
      assert.strictEqual(fs.readdirSync(tmpDir).filter(f => f.endsWith('.tmp')).length, 0, 'No leftover .tmp files');
      assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 1);

      // 9f. Guard abort before initial rename stops before any rename or overwrite
      let preInitialCalls = 0;
      assert.throws(() => {
        ipcSecurityMod.atomicJson(target, { seq: 4 }, {
          windowsRenameRetry: true,
          retryDelaysMs: [1, 1, 1],
          beforeRenameAttempt: () => { throw new Error('LIFECYCLE_GUARD_LOST'); },
          renameSync: () => { preInitialCalls++; }
        });
      }, /LIFECYCLE_GUARD_LOST/);
      assert.strictEqual(preInitialCalls, 0, 'Must abort before initial rename when guard fails');
      assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 1);

      // 9g. Ownership/guard loss AFTER first rename failure aborts immediately without retry or overwrite
      if (process.platform === 'win32') {
        let postFailAbortCalls = 0;
        let guardChecksAfterFirstRename = 0;
        assert.throws(() => {
          ipcSecurityMod.atomicJson(target, { seq: 4 }, {
            windowsRenameRetry: true,
            retryDelaysMs: [1, 1, 1],
            beforeRenameAttempt: () => {
              guardChecksAfterFirstRename++;
              if (guardChecksAfterFirstRename >= 2) {
                throw new Error('IPC owner record changed');
              }
            },
            renameSync: () => {
              postFailAbortCalls++;
              const err: any = new Error('EPERM');
              err.code = 'EPERM';
              err.syscall = 'rename';
              throw err;
            }
          });
        }, /IPC owner record changed/);
        assert.strictEqual(postFailAbortCalls, 1, 'Must abort immediately when owner/lifecycle check fails after first rename');
        assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 1);

        // 9h. Ownership/guard loss DURING sleep aborts before second rename
        let sleepAbortCalls = 0;
        let sleepGuardChecks = 0;
        assert.throws(() => {
          ipcSecurityMod.atomicJson(target, { seq: 4 }, {
            windowsRenameRetry: true,
            retryDelaysMs: [1, 1, 1],
            beforeRenameAttempt: () => {
              sleepGuardChecks++;
              if (sleepGuardChecks >= 3) {
                throw new Error('LIFECYCLE_GUARD_LOST');
              }
            },
            renameSync: () => {
              sleepAbortCalls++;
              const err: any = new Error('EPERM');
              err.code = 'EPERM';
              err.syscall = 'rename';
              throw err;
            }
          });
        }, /LIFECYCLE_GUARD_LOST/);
        assert.strictEqual(sleepAbortCalls, 1, 'Must abort before retry rename if guard is lost during sleep');
        assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 1);

        // 9i. Monotonic performance.now() retry budget re-checked after sleep & validation before next rename
        let budgetCalls = 0;
        let budgetChecks = 0;
        assert.throws(() => {
          ipcSecurityMod.atomicJson(target, { seq: 4 }, {
            windowsRenameRetry: true,
            retryDelaysMs: [1, 1, 1],
            maxElapsedMs: 10,
            beforeRenameAttempt: () => {
              budgetChecks++;
              if (budgetChecks === 3) {
                const { performance } = require('perf_hooks');
                const end = performance.now() + 20;
                while (performance.now() < end) {}
              }
            },
            renameSync: () => {
              budgetCalls++;
              const err: any = new Error('EPERM');
              err.code = 'EPERM';
              err.syscall = 'rename';
              throw err;
            }
          });
        }, /EPERM/);
        assert.strictEqual(budgetCalls, 1, 'Must not execute retry rename once monotonic retry budget expires after wait/validation');
        assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 1);
      }

      // 9j. lstatSync junction/symlink & non-regular target checks reject immediately (and after first rename failure)
      if (process.platform === 'win32') {
        const realDir = path.join(tmpDir, 'real-dir');
        const junctionPath = path.join(tmpDir, 'junction-target.json');
        fs.mkdirSync(realDir);
        fs.symlinkSync(realDir, junctionPath, 'junction');
        let junctionRenameCalled = false;
        assert.throws(() => {
          ipcSecurityMod.atomicJson(junctionPath, { seq: 5 }, {
            windowsRenameRetry: true,
            beforeRenameAttempt: () => {},
            renameSync: () => { junctionRenameCalled = true; }
          });
        }, /IPC_FILE_INVALID/);
        assert.strictEqual(junctionRenameCalled, false);

        // Target replaced by a junction after initial rename failure must abort before retry
        const morphTarget = path.join(tmpDir, 'morph-target.json');
        fs.writeFileSync(morphTarget, JSON.stringify({ seq: 6 }), 'utf8');
        let morphCalls = 0;
        assert.throws(() => {
          ipcSecurityMod.atomicJson(morphTarget, { seq: 7 }, {
            windowsRenameRetry: true,
            retryDelaysMs: [1, 1],
            beforeRenameAttempt: () => {},
            renameSync: () => {
              morphCalls++;
              fs.unlinkSync(morphTarget);
              fs.symlinkSync(realDir, morphTarget, 'junction');
              const err: any = new Error('EPERM');
              err.code = 'EPERM';
              err.syscall = 'rename';
              throw err;
            }
          });
        }, /IPC_FILE_INVALID/);
        assert.strictEqual(morphCalls, 1);

        // 9k. Real Windows ACL deny / read-only fail-closed checks
        const roTarget = path.join(tmpDir, 'ro.control.json');
        fs.writeFileSync(roTarget, JSON.stringify({ seq: 10 }), 'utf8');
        execFileSync('attrib', ['+R', roTarget], { windowsHide: true });
        try {
          assert.throws(() => {
            ipcSecurityMod.atomicJson(roTarget, { seq: 11 }, {
              windowsRenameRetry: true,
              retryDelaysMs: [1, 1],
              beforeRenameAttempt: () => {}
            });
          });
          assert.strictEqual(JSON.parse(fs.readFileSync(roTarget, 'utf8')).seq, 10);
        } finally {
          try { execFileSync('attrib', ['-R', roTarget], { windowsHide: true }); } catch {}
        }

        const denyDir = path.join(tmpDir, 'deny-dir');
        fs.mkdirSync(denyDir);
        const denyTarget = path.join(denyDir, 'control.json');
        fs.writeFileSync(denyTarget, JSON.stringify({ seq: 20 }), 'utf8');
        const userPrincipal = process.env.USERNAME || os.userInfo().username;
        execFileSync('icacls', [denyDir, '/deny', `${userPrincipal}:(W,DC)`], { stdio: 'ignore', windowsHide: true });
        try {
          assert.throws(() => {
            ipcSecurityMod.atomicJson(denyTarget, { seq: 21 }, {
              windowsRenameRetry: true,
              retryDelaysMs: [1, 1],
              beforeRenameAttempt: () => {}
            });
          });
        } finally {
          try { execFileSync('icacls', [denyDir, '/remove:d', userPrincipal], { stdio: 'ignore', windowsHide: true }); } catch {}
        }
      }

      // 9l. Scope verification: only writeControlFile & updateOwnerWorkerProcess opt into windowsRenameRetry
      const windowsScriptsDir = path.resolve(__dirname, '../../scripts/windows');
      const daemonSrc = fs.readFileSync(path.join(windowsScriptsDir, 'agent-daemon.js'), 'utf8');
      const optInMatches = daemonSrc.match(/windowsRenameRetry:\s*true/g) || [];
      assert.strictEqual(optInMatches.length, 2, 'Only writeControlFile and updateOwnerWorkerProcess may opt into windowsRenameRetry');
      for (const nonOptInFile of ['ipc-security.js', 'monitor-agent-health.js', 'recovery-transaction.js', 'session-recovery-budget.js']) {
        const src = fs.readFileSync(path.join(windowsScriptsDir, nonOptInFile), 'utf8');
        if (nonOptInFile !== 'ipc-security.js') {
          assert.strictEqual(/windowsRenameRetry/.test(src), false, `${nonOptInFile} must not opt into windowsRenameRetry`);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
    }
  });

  return { passed, failed };
}

if (require.main === module) {
  runIssue31BootRecoveryUnitTests().then(res => {
    console.log('Issue #31 Boot Recovery Unit Tests:', JSON.stringify(res));
    process.exit(res.failed > 0 ? 1 : 0);
  });
}
