import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import {
  AGENT_EXIT_CODES,
  NON_RETRYABLE_EXIT_CODES,
  buildSanitizedAgentEnv,
  classifyAgentExitCode,
  redactSensitiveLogLine,
  stripSensitiveEnvInPlace
} from '../../src/local-agent/service-exit-codes';

export async function runWindowsServiceStandardizationUnitTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  // 1. Exit code classifications & non-retryable fail-closed set
  try {
    assert.strictEqual(AGENT_EXIT_CODES.CLEAN, 0);
    assert.strictEqual(AGENT_EXIT_CODES.TRANSIENT_FAILURE, 1);
    assert.strictEqual(AGENT_EXIT_CODES.CONFIG_ERROR, 10);
    assert.strictEqual(AGENT_EXIT_CODES.LOCK_CONFLICT, 11);
    assert.strictEqual(AGENT_EXIT_CODES.POLICY_REJECTED, 12);
    assert.strictEqual(AGENT_EXIT_CODES.SHUTDOWN_TIMEOUT, 13);

    for (const code of [0, 10, 11, 12, 13]) {
      assert.strictEqual(NON_RETRYABLE_EXIT_CODES.has(code), true, `Exit code ${code} must be non-retryable`);
    }
    assert.strictEqual(NON_RETRYABLE_EXIT_CODES.has(1), false);
    assert.strictEqual(classifyAgentExitCode(11), 'LOCK_CONFLICT');
    assert.strictEqual(classifyAgentExitCode(12), 'POLICY_REJECTED');
    assert.strictEqual(classifyAgentExitCode(13), 'SHUTDOWN_TIMEOUT_LOCK_RETAINED');
    assert.strictEqual(classifyAgentExitCode(1), 'TRANSIENT_FAILURE');
    passed++;
  } catch (err) {
    console.error('Service exit code test failed:', err);
    failed++;
  }

  // 2. Least-privilege environment allowlist & sensitive env stripping
  try {
    const res = buildSanitizedAgentEnv(
      {
        PATH: 'C:\\Windows\\System32',
        USERPROFILE: 'C:\\Users\\isolated',
        TEMP: 'C:\\Temp',
        ADMIN_SECRET: 'super-admin-secret-value',
        MASTER_SECRET: 'super-master-secret-value',
        CLIENT_TOKEN: 'dsu_client_abc.def',
        ARBITRARY_CUSTOM_ENV: 'should-not-leak'
      },
      {
        GATEWAY_URL: 'wss://example.invalid/ws/agent',
        AGENT_ID: 'test-device',
        AGENT_NAME: 'Display-Node-1',
        AGENT_TOKEN: 'dsu_device_xyz.123',
        ALLOW_RAW_SHELL: 'false',
        MASTER_SECRET: 'file-master-secret',
        ADMIN_SECRET: 'file-admin-secret'
      }
    );

    assert.strictEqual(res.env.PATH, 'C:\\Windows\\System32');
    assert.strictEqual(res.env.USERPROFILE, 'C:\\Users\\isolated');
    assert.strictEqual(res.env.TEMP, 'C:\\Temp');
    assert.strictEqual(res.env.AGENT_ID, 'test-device');
    assert.strictEqual(res.env.AGENT_NAME, 'Display-Node-1');
    assert.strictEqual(res.env.AGENT_TOKEN, 'dsu_device_xyz.123');
    assert.strictEqual(res.env.ALLOW_RAW_SHELL, 'false');

    assert.strictEqual(res.env.ADMIN_SECRET, undefined);
    assert.strictEqual(res.env.MASTER_SECRET, undefined);
    assert.strictEqual(res.env.CLIENT_TOKEN, undefined);
    assert.strictEqual(res.env.ARBITRARY_CUSTOM_ENV, undefined);
    assert.ok(res.strippedSensitiveKeys.includes('ADMIN_SECRET'));
    assert.ok(res.strippedSensitiveKeys.includes('MASTER_SECRET'));
    assert.ok(res.strippedSensitiveKeys.includes('CLIENT_TOKEN'));
    assert.ok(res.droppedUnlistedKeys.includes('ARBITRARY_CUSTOM_ENV'));
    const mixed = buildSanitizedAgentEnv({ Path: 'system-path', agent_id: 'old' }, { AGENT_ID: 'new', unknown_secret: 'must-not-pass' });
    assert.strictEqual(mixed.env.PATH, 'system-path');
    assert.strictEqual(mixed.env.AGENT_ID, 'new');
    assert.strictEqual(mixed.env.agent_id, undefined);
    assert.strictEqual(mixed.env.unknown_secret, undefined);

    const mutableEnv: Record<string, string | undefined> = {
      AGENT_ID: 'dev-1',
      ADMIN_SECRET: 'secret-1',
      MASTER_SECRET: 'secret-2',
      CLIENT_TOKEN: 'dsu_client_123'
    };
    const stripped = stripSensitiveEnvInPlace(mutableEnv);
    assert.deepStrictEqual(stripped, ['ADMIN_SECRET', 'CLIENT_TOKEN', 'MASTER_SECRET']);
    assert.strictEqual(mutableEnv.AGENT_ID, 'dev-1');
    assert.strictEqual(mutableEnv.ADMIN_SECRET, undefined);
    passed++;
  } catch (err) {
    console.error('Sanitized env test failed:', err);
    failed++;
  }

  // 3. Log secret redaction
  try {
    const raw = 'token=dsu_device_abc123.sig ADMIN_SECRET=mysecret Bearer topsecret123';
    const redacted = redactSensitiveLogLine(raw);
    assert.ok(!redacted.includes('dsu_device_abc123'));
    assert.ok(!redacted.includes('mysecret'));
    assert.ok(!redacted.includes('topsecret123'));
    assert.ok(redacted.includes('<REDACTED'));
    passed++;
  } catch (err) {
    console.error('Log redaction test failed:', err);
    failed++;
  }

  // 4. Windows service scripts static contract verification (zero hardcoding / no Node count heuristic)
  try {
    const winDir = path.resolve(__dirname, '../../scripts/windows');
    const requiredFiles = [
      'agent-daemon.js',
      'ipc-control.js',
      'ipc-security.js',
      'ipc-private-acl.ps1',
      'migrate-private-dir-acl.ps1',
      'preflight-service-dirs.js',
      'launch-daemon.vbs',
      'service-config.json.example',
      'service-config.js',
      'service-common.ps1',
      'start-agent.ps1',
      'stop-agent.ps1',
      'restart-agent.ps1',
      'check-status.ps1',
      'register-agent-task.ps1',
      'register-health-monitor-task.ps1',
      'verify-health-monitor.ps1',
      'unregister-agent-task.ps1',
      'Start-Agent.bat',
      'Stop-Agent.bat',
      'Restart-Agent.bat',
      'Status-Agent.bat',
      'Enable-AutoStart.bat',
      'Disable-AutoStart.bat'
    ];
    for (const file of requiredFiles) {
      const fullPath = path.join(winDir, file);
      assert.ok(fs.existsSync(fullPath), `Missing Windows service script: ${file}`);
      const content = fs.readFileSync(fullPath, 'utf8');
      assert.ok(!content.includes('testuser'), `Hardcoded username found in ${file}`);
      assert.ok(!content.includes('devspace-ultra-src'), `Hardcoded legacy path found in ${file}`);
      assert.ok(!content.includes('nodeProcs.Count'), `Unsafe Node process count heuristic found in ${file}`);
    }

    const rootStartBat = fs.readFileSync(path.resolve(__dirname, '../../Start-Agent.bat'), 'utf8');
    const rootStopBat = fs.readFileSync(path.resolve(__dirname, '../../Stop-Agent.bat'), 'utf8');
    assert.ok(!rootStartBat.includes('testuser') && rootStartBat.includes('scripts\\windows\\start-agent.ps1'));
    assert.ok(!rootStopBat.includes('Stop-Process') && rootStopBat.includes('scripts\\windows\\stop-agent.ps1'));

    const registerPs1 = fs.readFileSync(path.join(winDir, 'register-agent-task.ps1'), 'utf8');
    assert.ok(registerPs1.includes('-RunLevel Limited'));
    assert.ok(registerPs1.includes("-TaskPath '\\'"));
    assert.ok(!registerPs1.includes("-TaskPath ''"));
    assert.ok(registerPs1.includes('-Force:([bool]$existing)'));
    assert.ok(registerPs1.includes('-MultipleInstances IgnoreNew'));
    assert.ok(registerPs1.includes('-ExecutionTimeLimit (New-TimeSpan -Days 0)'));

    const stopPs1 = fs.readFileSync(path.join(winDir, 'stop-agent.ps1'), 'utf8');
    const commonPs1 = fs.readFileSync(path.join(winDir, 'service-common.ps1'), 'utf8');
    assert.ok(commonPs1.includes('ipc-control.js'));
    assert.ok(stopPs1.includes('service-common.ps1') && stopPs1.includes('Assert-ServiceStatus'));
    assert.ok(stopPs1.includes('shutdown --device-id') && stopPs1.includes('AUDIT_REQUIRED'));
    assert.ok(!/\bStop-Process\s+-/i.test(stopPs1), 'Wildcard or unverified force-kill must not be restored');
    assert.ok(!/\bStop-ScheduledTask\s+-/i.test(stopPs1), 'Stop must not blindly stop a scheduled task');
    assert.ok(!stopPs1.includes('Remove-Item') || !stopPs1.includes('.lock'));
    passed++;
  } catch (err) {
    console.error('Windows script static contract test failed:', err);
    failed++;
  }

  // 5. Standalone launcher resolves the configured release's dotenv dependency.
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'dsu-launcher-config-'));
  try {
    const release = path.resolve(__dirname, '../..');
    const launcher = path.join(fixture, 'launcher');
    const config = path.join(fixture, 'config');
    fs.mkdirSync(launcher);
    fs.mkdirSync(config);
    fs.copyFileSync(path.join(release, 'scripts', 'windows', 'service-config.js'), path.join(launcher, 'service-config.js'));
    fs.writeFileSync(path.join(launcher, 'service-config.json'), JSON.stringify({ releaseDir: release, configDir: '../config' }));
    fs.writeFileSync(path.join(config, '.env'), 'AGENT_ID=standalone-launcher-test\nAGENT_TOKEN=fixture-token-must-not-print\n');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DEVSPACE_|AGENT_|NODE_PATH$)/i.test(key)));
    const result = spawnSync(process.execPath, [path.join(launcher, 'service-config.js')], {
      cwd: config, env, encoding: 'utf8', timeout: 30000, windowsHide: true
    });
    assert.strictEqual(result.status, 0, result.stderr);
    const identity = JSON.parse(result.stdout);
    assert.strictEqual(identity.deviceId, 'standalone-launcher-test');
    assert.strictEqual(identity.configDir, config);
    assert.strictEqual(identity.releaseDir, release);
    assert.ok(!result.stdout.includes('fixture-token-must-not-print'));
    passed++;
  } catch (err) {
    console.error('Standalone launcher configuration test failed:', err);
    failed++;
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }

  // Issue #29: independent diagnostic monitor is bounded, identity-aware and never authorizes recovery.
  try {
    const monitor = require(path.resolve(__dirname, '../../scripts/windows/monitor-agent-health.js'));
    const ctx = { deviceId: 'fixture', configDir: path.resolve('config-fixture'), releaseDir: path.resolve('release-fixture') };
    const now = 1_000_000;
    const healthy = { ok: true, ...ctx, daemonPid: 11, agentPid: 12, isTerminating: false,
      lockExists: true, lockOwnerPid: 12, gatewayConnection: { state: 'HEARTBEAT_ACK', recentAck: true, ageMs: 1000 } };
    assert.strictEqual(monitor.classifyHealth(healthy, ctx, true, undefined, now).phase, 'HEALTHY');
    const stale = { ...healthy, gatewayConnection: { ...healthy.gatewayConnection, ageMs: 45_001 } };
    const pending = monitor.classifyHealth(stale, ctx, true, undefined, now);
    assert.strictEqual(pending.phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth(stale, ctx, true, pending, now + 299_999).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth(stale, ctx, true, pending, now + 300_000).phase, 'ALERT');
    assert.strictEqual(monitor.classifyHealth(healthy, ctx, true, pending, now + 300_000).firstUnhealthyAt, null);
    assert.strictEqual(monitor.classifyHealth({ ...healthy, releaseDir: path.resolve('other') }, ctx, true, undefined, now).reason, 'SERVICE_IDENTITY_MISMATCH');
    const offline = { ok: false, error: 'CONTROL_NOT_FOUND: fixture', lastKnownHealth: { phase: 'STOPPED', reason: 'OPERATOR_STOP' } };
    assert.strictEqual(monitor.classifyHealth(offline, ctx, false, undefined, now).phase, 'EXPECTED_STOP');
    assert.strictEqual(monitor.classifyHealth(offline, ctx, true, undefined, now).phase, 'PENDING');
    for (const phase of ['FAIL_CLOSED', 'CIRCUIT_BREAKER', 'STOPPED_UNCLEAN']) {
      assert.strictEqual(monitor.classifyHealth({ ...offline, lastKnownHealth: { phase } }, ctx, false, undefined, now).phase, 'ALERT');
    }
    const install = fs.readFileSync(path.resolve(__dirname, '../../scripts/windows/register-health-monitor-task.ps1'), 'utf8');
    assert.ok(install.includes('-ConfirmInstall') && install.includes('-RunLevel Limited'));
    assert.ok(!/Start-ScheduledTask|Stop-ScheduledTask|Restart-Service|Stop-Process|Remove-Item|\s-Force\b/i.test(install));

    const verifyMon = fs.readFileSync(path.resolve(__dirname, '../../scripts/windows/verify-health-monitor.ps1'), 'utf8');
    assert.ok(!/Register-ScheduledTask|Unregister-ScheduledTask|Start-ScheduledTask|Stop-ScheduledTask|Stop-Process|Remove-Item|Set-Acl/i.test(verifyMon));

    const migratePs1 = fs.readFileSync(path.resolve(__dirname, '../../scripts/windows/migrate-private-dir-acl.ps1'), 'utf8');
    assert.ok(migratePs1.includes('-ConfirmMigrate') && migratePs1.includes('ipc-private-acl.ps1'));
    assert.ok(!/\btakeown\b|-Recurse\b|SetOwner\s*\(/i.test(migratePs1), 'Migration script must never takeown or recurse');

    // F02: IPC_OWNER_NOT_LIVE + FAIL_CLOSED diagnostic correlation & stale/mismatched rejection
    const bootA = 'a'.repeat(64);
    const bootB = 'b'.repeat(64);
    const instOld = '1'.repeat(32);
    const instOwner = '2'.repeat(32);
    const instNew = '3'.repeat(32);
    const validFailDiag = {
      deviceId: 'fixture',
      state: 'FAIL_CLOSED',
      reason: 'IPC_ACL_INVALID_BACKUP_DIR',
      recordedAt: new Date(now - 1000).toISOString(),
      bootEpochFingerprint: bootB,
      attemptInstanceId: instNew,
      previousInstanceId: instOwner
    };
    const ownerNotLiveAlert = monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true }, true, undefined, now);
    assert.strictEqual(ownerNotLiveAlert.phase, 'ALERT');
    assert.strictEqual(ownerNotLiveAlert.reason, 'IPC_ACL_INVALID_BACKUP_DIR');

    // Healthy live session with coexisting FAIL_CLOSED diagnostic must NEVER be overridden
    const healthyWithOldDiag = monitor.classifyHealth({
      ...healthy,
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true }, true, undefined, now);
    assert.strictEqual(healthyWithOldDiag.phase, 'HEALTHY');
    assert.strictEqual(healthyWithOldDiag.reason, 'RECENT_GATEWAY_ACK');

    // Stale diagnostic older than ownerContext.startedAt -> rejected (PENDING, not immediate ALERT)
    const staleOwnerDiag = monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 5_000 },
      recoveryDiagnostic: { ...validFailDiag, attemptInstanceId: instOld, previousInstanceId: undefined, recordedAt: new Date(now - 20_000).toISOString() }
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true }, true, undefined, now);
    assert.strictEqual(staleOwnerDiag.phase, 'PENDING');
    assert.strictEqual(staleOwnerDiag.reason, 'IPC_OWNER_NOT_LIVE');

    // Stale diagnostic older than previous HEALTHY sample -> rejected
    const stalePrevHealthy = monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 30_000 },
      recoveryDiagnostic: { ...validFailDiag, recordedAt: new Date(now - 20_000).toISOString() }
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true }, true, { phase: 'HEALTHY', recordedAt: new Date(now - 5_000).toISOString() }, now);
    assert.strictEqual(stalePrevHealthy.phase, 'PENDING');

    // Mismatched boot identity, mismatched deviceId, mismatched previousInstanceId, or missing boot fingerprint -> rejected
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      recoveryDiagnostic: { ...validFailDiag, bootEpochFingerprint: bootA }
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      recoveryDiagnostic: { ...validFailDiag, deviceId: 'other-device' }
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000 },
      recoveryDiagnostic: { ...validFailDiag, previousInstanceId: instOld }
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      recoveryDiagnostic: { state: 'FAIL_CLOSED', reason: 'IPC_ACL_INVALID_BACKUP_DIR', recordedAt: new Date(now - 1000).toISOString() }
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true }, true, undefined, now).phase, 'PENDING');

    // B02/B03/B04 contracts: verify-health-monitor, monitor correlation & migrate state machine
    assert.ok(verifyMon.includes('Assert-ServiceStatus') && verifyMon.includes('HEARTBEAT_ACK') && verifyMon.includes('MONITOR_TASK_FUTURE_TIMESTAMP'));
    assert.ok(migratePs1.includes('PRECHECK_VERIFIED') && migratePs1.includes('PRE_MUTATION_AUDIT_PERSISTED') &&
      migratePs1.includes('ACL_MUTATION_ATTEMPTED') && migratePs1.includes('ACL_MUTATED') &&
      migratePs1.includes('VALIDATOR_VERIFIED') && migratePs1.includes('AUDIT_COMMITTED') &&
      migratePs1.includes('MUTATION_UNCERTAIN'));

    // B03: requireAttemptCorrelation rejects missing attemptId, missing previousInstanceId, unrelated expectedAttemptInstanceId, and ambiguous CONTROL_NOT_FOUND
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryDiagnostic: { ...validFailDiag, attemptInstanceId: undefined }
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryDiagnostic: { ...validFailDiag, previousInstanceId: undefined }
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'CONTROL_NOT_FOUND: fixture',
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true }, false, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true, expectedAttemptInstanceId: instOld }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true, expectedAttemptInstanceId: instNew }, true, undefined, now).phase, 'ALERT');

    // R3-01 / B03: missing expectedAttemptInstanceId must NOT match solely via previousInstanceId;
    // recoveryContext.bootEpochFingerprint and startedAt must also match.
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true, expectedPreviousInstanceId: instOwner }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryContext: { expectedAttemptInstanceId: instNew, expectedPreviousInstanceId: instOwner, bootEpochFingerprint: bootA, startedAt: now - 5_000 },
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true, requireRecoveryContextMeta: true }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryContext: { expectedAttemptInstanceId: instNew, expectedPreviousInstanceId: instOwner, bootEpochFingerprint: bootB, startedAt: now - 500 },
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true, requireRecoveryContextMeta: true }, true, undefined, now).phase, 'PENDING');
    assert.strictEqual(monitor.classifyHealth({
      ok: false,
      error: 'IPC_OWNER_NOT_LIVE: operator reconciliation required.',
      ownerContext: { instanceId: instOwner, startedAt: now - 10_000, bootEpochFingerprint: bootA },
      recoveryContext: { expectedAttemptInstanceId: instNew, expectedPreviousInstanceId: instOwner, bootEpochFingerprint: bootB, startedAt: now - 5_000 },
      recoveryDiagnostic: validFailDiag
    }, { ...ctx, currentBootEpochFingerprint: bootB, requireCurrentBootMatch: true, requireAttemptCorrelation: true, requireRecoveryContextMeta: true }, true, undefined, now).phase, 'ALERT');
    assert.ok(migratePs1.includes('Write-ImmutableAuditFile') && migratePs1.includes('.pre-mutation') && migratePs1.includes('.error'));
    passed++;
  } catch (err) {
    console.error('Independent health monitor contract failed:', err);
    failed++;
  }

  return { passed, failed };
}
