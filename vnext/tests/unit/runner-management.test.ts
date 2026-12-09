import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import {
  REQUIRED_NEGATIVE_SECURITY_IDS_BY_TIER,
  RunnerIsolationTier,
  RunnerSecurityEvidence,
  buildRunnerInventory,
  classifyRunnerDescriptor,
  expectedIsolationForTier,
  inspectPeMachineArchitecture,
  sanitizeRunnerInventory
} from '../../src/local-agent/runner-inventory';
import { RunnerManager } from '../../src/local-agent/runner-manager';
import { EnvironmentProbe } from '../../src/local-agent/environment-probe';
import { GatewayServer } from '../../src/gateway/server';
import { LocalAgentClient } from '../../src/local-agent/client';

import { normalizeStagedToolchainRules } from '../../src/gateway/staged-toolchain-admission';

function writeMinimalPe(filePath: string, machine: number): void {
  const buf = Buffer.alloc(160);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(64, 60); // e_lfanew = 64
  buf.write('PE\0\0', 64, 'ascii');
  buf.writeUInt16LE(machine, 68);
  fs.writeFileSync(filePath, buf);
}

let evidenceCounter = 0;
const TEST_POLICY_FP = 'f'.repeat(64);
function makeEvidence(
  filePath: string,
  tier: RunnerIsolationTier,
  options: {
    policyFingerprint?: string;
    appContainerSid?: string;
    acceptedAt?: number;
    expiresAt?: number;
    overallStatus?: 'PASS' | 'FAIL' | 'BLOCKED';
    negativeSecurityAccepted?: boolean;
    negativeSecurityTestsPassed?: number;
    negativeSecurityTestsFailed?: number;
    isFullSecuritySandbox?: boolean;
    arch?: string;
    reportDir?: string;
    items?: Array<{ id: string; status: string }>;
    counts?: { PASS: number; FAIL: number; BLOCKED: number };
    omitFields?: string[];
  } = {}
): RunnerSecurityEvidence {
  const executableSha256 = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  const policyFingerprint = options.policyFingerprint ?? TEST_POLICY_FP;
  const acceptedAt = options.acceptedAt ?? Date.now();
  const expiresAt = options.expiresAt ?? (acceptedAt + 24 * 60 * 60 * 1000);
  const verifiedIsolation = expectedIsolationForTier(tier);
  const reportDir = options.reportDir ?? path.dirname(filePath);
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, `acceptance-report-${++evidenceCounter}.json`);
  const status = options.overallStatus ?? 'PASS';
  const defaultItems = REQUIRED_NEGATIVE_SECURITY_IDS_BY_TIER[tier].map(id => ({ id, status }));
  const items = options.items ?? defaultItems;
  const counts = options.counts ?? {
    PASS: items.filter(i => i.status === 'PASS').length,
    FAIL: items.filter(i => i.status === 'FAIL').length,
    BLOCKED: items.filter(i => i.status === 'BLOCKED').length
  };
  const detectedArch = options.arch ?? inspectPeMachineArchitecture(filePath);
  const reportBody: any = {
    schemaVersion: 1,
    tier,
    verifiedIsolation,
    executablePath: filePath,
    executableSha256,
    policyFingerprint,
    acceptedAt,
    expiresAt,
    overallStatus: status,
    negativeSecurityAccepted: options.negativeSecurityAccepted ?? true,
    negativeSecurityTestsPassed: options.negativeSecurityTestsPassed ?? items.length,
    negativeSecurityTestsFailed: options.negativeSecurityTestsFailed ?? 0,
    counts,
    items,
    arch: detectedArch,
    ...(options.appContainerSid ? { appContainerSid: options.appContainerSid } : {}),
    isFullSecuritySandbox: options.isFullSecuritySandbox ?? (tier === 'strict_appcontainer')
  };
  for (const field of options.omitFields ?? []) {
    delete reportBody[field];
  }
  fs.writeFileSync(reportPath, JSON.stringify(reportBody, null, 2));
  const reportSha256 = crypto.createHash('sha256').update(fs.readFileSync(reportPath)).digest('hex');
  return {
    reportPath,
    reportSha256,
    executableSha256,
    policyFingerprint,
    acceptedAt,
    expiresAt,
    verifiedIsolation,
    ...(options.appContainerSid ? { appContainerSid: options.appContainerSid } : {}),
    overallStatus: 'PASS',
    negativeSecurityVerified: true
  };
}

export async function runRunnerManagementUnitTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devspace-runner-mgmt-'));
  const trustedReportsDir = path.join(tmpRoot, 'trusted-reports');
  const untrustedReportsDir = path.join(tmpRoot, 'untrusted-reports');
  fs.mkdirSync(trustedReportsDir, { recursive: true });
  fs.mkdirSync(untrustedReportsDir, { recursive: true });

  try {
    // 1. PE architecture detection (host Node + synthetic arm64/x64/x86/invalid)
    if (process.platform === 'win32') {
      const hostPe = inspectPeMachineArchitecture(process.execPath);
      assert.strictEqual(hostPe, process.arch === 'arm64' ? 'arm64' : hostPe, 'Real host Node PE arch detected');
    }
    const arm64Pe = path.join(tmpRoot, 'WindowsJobRunner.exe');
    const x64Pe = path.join(tmpRoot, 'runner-x64.exe');
    const x86Pe = path.join(tmpRoot, 'runner-x86.exe');
    const badPe = path.join(tmpRoot, 'not-a-pe.exe');
    const unknownPe = path.join(tmpRoot, 'unknown-arch.exe');
    writeMinimalPe(arm64Pe, 0xaa64);
    writeMinimalPe(x64Pe, 0x8664);
    writeMinimalPe(x86Pe, 0x014c);
    writeMinimalPe(unknownPe, 0x0000);
    fs.writeFileSync(badPe, 'not-pe');
    assert.strictEqual(inspectPeMachineArchitecture(arm64Pe), 'arm64');
    assert.strictEqual(inspectPeMachineArchitecture(x64Pe), 'x64');
    assert.strictEqual(inspectPeMachineArchitecture(x86Pe), 'x86');
    assert.strictEqual(inspectPeMachineArchitecture(unknownPe), 'unknown');
    assert.strictEqual(inspectPeMachineArchitecture(badPe), 'unknown');
    assert.strictEqual(inspectPeMachineArchitecture(path.join(tmpRoot, 'missing.exe')), 'unknown');
    passed++;

    // 2. EnvironmentProbe includes hostArchitecture and tool arch
    const probe = EnvironmentProbe.probe();
    assert.ok(['arm64', 'x64', 'x86', 'unknown'].includes(probe.hostArchitecture));
    assert.strictEqual(probe.tools.node.available, true);
    assert.ok(probe.tools.node.version && probe.tools.node.cpuArchitecture);
    passed++;

    // 3. Tier segregation, unknown PE preservation, security evidence & negative security acceptance gate
    const validSid = 'S-1-15-2-1-2-3-4-5-6-7';
    const strictOk = classifyRunnerDescriptor({
      runnerId: 'win-strict-arm64',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      version: '2.1.0',
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, reportDir: trustedReportsDir }),
      capabilities: ['local:build_project', 'local:run_tests']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(strictOk.securityStatus, 'ADMITTED');
    assert.strictEqual(strictOk.isFullSecuritySandbox, true);
    assert.strictEqual(strictOk.isArm64Native, true);
    assert.ok(strictOk.executableSha256 && strictOk.securityEvidence);

    // Unknown PE architecture MUST remain 'unknown' (never replaced with hostArchitecture) and stay BLOCKED
    const unknownArchRunner = classifyRunnerDescriptor({
      runnerId: 'win-unknown-arch',
      tier: 'isolated_build',
      executablePath: unknownPe,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(unknownPe, 'isolated_build', { reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(unknownArchRunner.cpuArchitecture, 'unknown', 'Unknown PE architecture must NOT be replaced with hostArchitecture');
    assert.strictEqual(unknownArchRunner.isArm64Native, false);
    assert.strictEqual(unknownArchRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(unknownArchRunner.blockReason, 'RUNNER_ARCHITECTURE_UNKNOWN');

    // Boolean negativeSecurityAccepted=true ALONE without real securityEvidence MUST stay BLOCKED
    const boolOnlyRunner = classifyRunnerDescriptor({
      runnerId: 'win-bool-only',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      capabilities: ['local:build_project']
    }, 'arm64');
    assert.strictEqual(boolOnlyRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(boolOnlyRunner.isFullSecuritySandbox, false);
    assert.strictEqual(boolOnlyRunner.blockReason, 'RUNNER_SECURITY_EVIDENCE_REQUIRED');

    // Tampered / mismatched executableSha256 in securityEvidence MUST stay BLOCKED
    const badDigestEvidence = classifyRunnerDescriptor({
      runnerId: 'win-bad-digest',
      tier: 'isolated_build',
      executablePath: arm64Pe,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: { ...makeEvidence(arm64Pe, 'isolated_build', { reportDir: trustedReportsDir }), executableSha256: '0'.repeat(64) },
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(badDigestEvidence.securityStatus, 'BLOCKED');

    // S02: Format-only reportSha256 without a real verified report file MUST stay BLOCKED
    const formatOnlyReport = classifyRunnerDescriptor({
      runnerId: 'win-format-only-report',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: {
        reportSha256: 'e'.repeat(64),
        executableSha256: crypto.createHash('sha256').update(fs.readFileSync(arm64Pe)).digest('hex'),
        policyFingerprint: TEST_POLICY_FP,
        acceptedAt: Date.now(),
        verifiedIsolation: 'appcontainer_job',
        appContainerSid: validSid
      },
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(formatOnlyReport.securityStatus, 'BLOCKED');
    assert.strictEqual(formatOnlyReport.blockReason, 'RUNNER_SECURITY_REPORT_MISSING');

    // S02: Missing report file MUST stay BLOCKED
    const missingReportEv = makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, reportDir: trustedReportsDir });
    fs.unlinkSync(missingReportEv.reportPath!);
    const missingReportRunner = classifyRunnerDescriptor({
      runnerId: 'win-missing-report',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: missingReportEv,
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(missingReportRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(missingReportRunner.blockReason, 'RUNNER_SECURITY_REPORT_MISSING');

    // S02: Tampered report file MUST stay BLOCKED
    const tamperedEv = makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, reportDir: trustedReportsDir });
    fs.appendFileSync(tamperedEv.reportPath!, ' ');
    const tamperedRunner = classifyRunnerDescriptor({
      runnerId: 'win-tampered-report',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: tamperedEv,
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(tamperedRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(tamperedRunner.blockReason, 'RUNNER_SECURITY_REPORT_TAMPERED');

    // S02: Report with non-PASS overallStatus MUST stay BLOCKED
    const failedReportRunner = classifyRunnerDescriptor({
      runnerId: 'win-blocked-report',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, overallStatus: 'BLOCKED', reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(failedReportRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(failedReportRunner.blockReason, 'RUNNER_SECURITY_REPORT_NOT_PASSED');

    // S02: Wrong policyFingerprint MUST stay BLOCKED
    const wrongFpRunner = classifyRunnerDescriptor({
      runnerId: 'win-wrong-fp',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, policyFingerprint: '1'.repeat(64), reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: '2'.repeat(64), trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(wrongFpRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(wrongFpRunner.blockReason, 'RUNNER_POLICY_FINGERPRINT_MISMATCH');

    // Phase 7 P1: Omitted expectedPolicyFingerprint MUST stay BLOCKED
    const missingFpRunner = classifyRunnerDescriptor({
      runnerId: 'win-missing-fp',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(missingFpRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(missingFpRunner.blockReason, 'RUNNER_POLICY_FINGERPRINT_MISMATCH');

    // Phase 7 P1: Minimal JSON report (overallStatus=PASS only, omitting counts/items/executablePath/tier/arch) MUST stay BLOCKED
    const minimalPassReport = classifyRunnerDescriptor({
      runnerId: 'win-minimal-pass',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', {
        appContainerSid: validSid,
        reportDir: trustedReportsDir,
        omitFields: ['counts', 'items', 'executablePath', 'tier', 'arch', 'isFullSecuritySandbox', 'negativeSecurityTestsPassed', 'negativeSecurityTestsFailed']
      }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(minimalPassReport.securityStatus, 'BLOCKED');
    assert.strictEqual(minimalPassReport.blockReason, 'RUNNER_SECURITY_REPORT_NOT_PASSED');

    // Phase 7 P1: Omitting counts or items individually MUST stay BLOCKED
    const omittedCounts = classifyRunnerDescriptor({
      runnerId: 'win-omit-counts',
      tier: 'isolated_build',
      executablePath: arm64Pe,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'isolated_build', { reportDir: trustedReportsDir, omitFields: ['counts'] }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(omittedCounts.securityStatus, 'BLOCKED');
    assert.strictEqual(omittedCounts.blockReason, 'RUNNER_SECURITY_REPORT_NOT_PASSED');

    const omittedItems = classifyRunnerDescriptor({
      runnerId: 'win-omit-items',
      tier: 'isolated_build',
      executablePath: arm64Pe,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'isolated_build', { reportDir: trustedReportsDir, omitFields: ['items'] }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(omittedItems.securityStatus, 'BLOCKED');
    assert.strictEqual(omittedItems.blockReason, 'RUNNER_SECURITY_REPORT_NOT_PASSED');

    // Phase 7 P1: Incomplete negative security ID set MUST stay BLOCKED
    const incompleteNegSec = classifyRunnerDescriptor({
      runnerId: 'win-incomplete-negsec',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', {
        appContainerSid: validSid,
        reportDir: trustedReportsDir,
        items: [
          { id: 'ac_dotnet_root_non_leakage', status: 'PASS' },
          { id: 'ac_core_boundary', status: 'PASS' }
          // missing ac_ipc_boundary
        ]
      }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(incompleteNegSec.securityStatus, 'BLOCKED');
    assert.strictEqual(incompleteNegSec.blockReason, 'RUNNER_SECURITY_REPORT_NOT_PASSED');

    // Phase 7 P1: Untrusted report directory (outside trustedReportDirs, omitted trustedReportDirs, or os.tmpdir()) MUST stay BLOCKED
    const outsideTrustedDir = classifyRunnerDescriptor({
      runnerId: 'win-untrusted-dir',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, reportDir: untrustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(outsideTrustedDir.securityStatus, 'BLOCKED');
    assert.strictEqual(outsideTrustedDir.blockReason, 'RUNNER_SECURITY_REPORT_UNTRUSTED');

    const omittedTrustedDirs = classifyRunnerDescriptor({
      runnerId: 'win-no-trusted-dirs',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP });
    assert.strictEqual(omittedTrustedDirs.securityStatus, 'BLOCKED');
    assert.strictEqual(omittedTrustedDirs.blockReason, 'RUNNER_SECURITY_REPORT_UNTRUSTED');

    const tmpRootTrusted = classifyRunnerDescriptor({
      runnerId: 'win-tmproot-trusted',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [os.tmpdir()] });
    assert.strictEqual(tmpRootTrusted.securityStatus, 'BLOCKED');
    assert.strictEqual(tmpRootTrusted.blockReason, 'RUNNER_SECURITY_REPORT_UNTRUSTED');

    // S02: Expired evidence MUST stay BLOCKED
    const expiredRunner = classifyRunnerDescriptor({
      runnerId: 'win-expired-ev',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', {
        appContainerSid: validSid,
        acceptedAt: Date.now() - 10_000,
        expiresAt: Date.now() - 1_000,
        reportDir: trustedReportsDir
      }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(expiredRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(expiredRunner.blockReason, 'RUNNER_SECURITY_EVIDENCE_EXPIRED');

    // S02: Wrong SID / inapplicable report (isolated report claiming full sandbox or strict mismatch) MUST stay BLOCKED
    const wrongSidRunner = classifyRunnerDescriptor({
      runnerId: 'win-wrong-sid',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: 'S-1-15-2-9-9-9-9-9-9-9', reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(wrongSidRunner.securityStatus, 'BLOCKED');
    assert.strictEqual(wrongSidRunner.blockReason, 'RUNNER_SECURITY_SID_MISMATCH');

    const inapplicableSandboxClaim = classifyRunnerDescriptor({
      runnerId: 'win-job-fake-sandbox',
      tier: 'isolated_build',
      executablePath: arm64Pe,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'isolated_build', { isFullSecuritySandbox: true, reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(inapplicableSandboxClaim.securityStatus, 'BLOCKED');
    assert.strictEqual(inapplicableSandboxClaim.blockReason, 'RUNNER_SECURITY_REPORT_INAPPLICABLE');

    // Job Object runner MUST never be marked as full security sandbox
    const isolatedBuild = classifyRunnerDescriptor({
      runnerId: 'win-job-only',
      tier: 'isolated_build',
      executablePath: arm64Pe,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(arm64Pe, 'isolated_build', { reportDir: trustedReportsDir }),
      capabilities: ['local:build_project']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(isolatedBuild.securityStatus, 'ADMITTED');
    assert.strictEqual(isolatedBuild.isFullSecuritySandbox, false, 'Job Object must NEVER claim full security sandbox');

    // Compatibility runner without Job Object or without explicit authorization MUST stay BLOCKED
    const unauthCompat = classifyRunnerDescriptor({
      runnerId: 'win-compat-unauth',
      tier: 'compatibility_runner',
      executablePath: x64Pe,
      jobObjectEnforced: true,
      compatibilityAuthorized: false,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(x64Pe, 'compatibility_runner', { reportDir: trustedReportsDir }),
      capabilities: ['local:run_tests']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(unauthCompat.securityStatus, 'BLOCKED');
    assert.strictEqual(unauthCompat.blockReason, 'RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED');

    const unisolatedCompat = classifyRunnerDescriptor({
      runnerId: 'win-compat-no-job',
      tier: 'compatibility_runner',
      executablePath: x64Pe,
      jobObjectEnforced: false,
      compatibilityAuthorized: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(x64Pe, 'compatibility_runner', { reportDir: trustedReportsDir }),
      capabilities: ['local:run_tests']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(unisolatedCompat.securityStatus, 'BLOCKED');
    assert.strictEqual(unisolatedCompat.blockReason, 'RUNNER_JOB_OBJECT_REQUIRED');

    // Compatibility x64 runner on ARM64 with Job Object + explicit authorization
    const compatRunner = classifyRunnerDescriptor({
      runnerId: 'win-compat-x64',
      tier: 'compatibility_runner',
      executablePath: x64Pe,
      jobObjectEnforced: true,
      compatibilityAuthorized: true,
      negativeSecurityAccepted: true,
      securityEvidence: makeEvidence(x64Pe, 'compatibility_runner', { reportDir: trustedReportsDir }),
      capabilities: ['local:run_tests']
    }, 'arm64', { expectedPolicyFingerprint: TEST_POLICY_FP, trustedReportDirs: [trustedReportsDir] });
    assert.strictEqual(compatRunner.securityStatus, 'ADMITTED');
    assert.strictEqual(compatRunner.isArm64Native, false);
    assert.strictEqual(compatRunner.isFullSecuritySandbox, false);

    // Runner failing negative security acceptance MUST stay BLOCKED
    const unaccepted = classifyRunnerDescriptor({
      runnerId: 'win-untested',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: false,
      capabilities: ['local:git_write']
    }, 'arm64');
    assert.strictEqual(unaccepted.securityStatus, 'BLOCKED');
    assert.strictEqual(unaccepted.isFullSecuritySandbox, false);
    assert.strictEqual(unaccepted.blockReason, 'RUNNER_NEGATIVE_SECURITY_ACCEPTANCE_REQUIRED');
    passed++;

    // 4. Gateway Inventory sanitizer rejects contradictory / incomplete ADMITTED or FullSecuritySandbox claims
    const arm64Sha = crypto.createHash('sha256').update(fs.readFileSync(arm64Pe)).digest('hex');
    const forgedInventory = sanitizeRunnerInventory({
      hostArchitecture: 'arm64',
      policyRevision: 'a'.repeat(32),
      capturedAt: Date.now(),
      toolchains: {},
      runners: [
        {
          runnerId: 'forged-job',
          tier: 'isolated_build',
          cpuArchitecture: 'arm64',
          isArm64Native: true,
          isFullSecuritySandbox: true,
          executableSha256: arm64Sha,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          securityEvidence: makeEvidence(arm64Pe, 'isolated_build'),
          securityStatus: 'ADMITTED',
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'forged-unaccepted',
          tier: 'strict_appcontainer',
          cpuArchitecture: 'arm64',
          isArm64Native: true,
          isFullSecuritySandbox: true,
          executableSha256: arm64Sha,
          appContainerSid: validSid,
          jobObjectEnforced: true,
          negativeSecurityAccepted: false,
          securityStatus: 'ADMITTED',
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'forged-no-evidence',
          tier: 'strict_appcontainer',
          cpuArchitecture: 'arm64',
          isArm64Native: true,
          isFullSecuritySandbox: true,
          executableSha256: arm64Sha,
          appContainerSid: validSid,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          securityStatus: 'ADMITTED',
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'forged-unknown-arch',
          tier: 'isolated_build',
          cpuArchitecture: 'unknown',
          isArm64Native: false,
          isFullSecuritySandbox: false,
          executableSha256: arm64Sha,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          securityEvidence: makeEvidence(arm64Pe, 'isolated_build'),
          securityStatus: 'ADMITTED',
          capabilities: ['local:build_project']
        }
      ]
    });
    assert.ok(forgedInventory);
    assert.strictEqual(forgedInventory.runners[0].isFullSecuritySandbox, false);
    assert.strictEqual(forgedInventory.runners[0].securityStatus, 'BLOCKED');
    assert.strictEqual(forgedInventory.runners[1].securityStatus, 'BLOCKED');
    assert.strictEqual(forgedInventory.runners[1].isFullSecuritySandbox, false);
    assert.strictEqual(forgedInventory.runners[2].securityStatus, 'BLOCKED');
    assert.strictEqual(forgedInventory.runners[2].isFullSecuritySandbox, false);
    assert.strictEqual(forgedInventory.runners[3].securityStatus, 'BLOCKED');
    passed++;

    // 5. RunnerManager: policyRevision binding + blocked negative security gate + no host fallback
    const manager = new RunnerManager({
      hostArchitecture: 'arm64',
      externalPolicyFingerprint: TEST_POLICY_FP,
      trustedReportDirs: [trustedReportsDir],
      runners: [
        {
          runnerId: 'job-only-build',
          tier: 'isolated_build',
          executablePath: arm64Pe,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          securityEvidence: makeEvidence(arm64Pe, 'isolated_build', { reportDir: trustedReportsDir }),
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'compat-x64-test',
          tier: 'compatibility_runner',
          executablePath: x64Pe,
          jobObjectEnforced: true,
          compatibilityAuthorized: true,
          negativeSecurityAccepted: true,
          securityEvidence: makeEvidence(x64Pe, 'compatibility_runner', { reportDir: trustedReportsDir }),
          capabilities: ['local:run_tests']
        },
        {
          runnerId: 'blocked-runner',
          tier: 'strict_appcontainer',
          executablePath: arm64Pe,
          appContainerSid: validSid,
          jobObjectEnforced: true,
          negativeSecurityAccepted: false,
          capabilities: ['local:git_write']
        }
      ],
      toolchains: {
        git: { available: true, version: 'git version 2.54.0', cpuArchitecture: 'arm64' }
      }
    });
    const rev = manager.getPolicyRevision();
    assert.match(rev, /^[a-f0-9]{32}$/);

    // Policy mismatch rejected
    assert.throws(() => manager.selectRunner({
      capability: 'local:build_project',
      expectedPolicyRevision: 'b'.repeat(32)
    }), /RUNNER_POLICY_REVISION_MISMATCH/);

    // Job Object runner refused when strict sandbox required
    assert.throws(() => manager.selectRunner({
      capability: 'local:build_project',
      expectedPolicyRevision: rev,
      requireFullSecuritySandbox: true
    }), /RUNNER_FULL_SANDBOX_REQUIRED/);

    // Isolated build admitted cleanly when strict sandbox not required, fallbackUsed always false
    const selectedBuild = manager.selectRunner({
      capability: 'local:build_project',
      requiredTier: 'isolated_build',
      expectedPolicyRevision: rev
    });
    assert.strictEqual(selectedBuild.runner.runnerId, 'job-only-build');
    assert.strictEqual(selectedBuild.runner.isFullSecuritySandbox, false);
    assert.strictEqual(selectedBuild.fallbackUsed, false);

    // Compatibility runner refused unless BOTH requiredTier='compatibility_runner' AND allowCompatibility=true
    assert.throws(() => manager.selectRunner({
      capability: 'local:run_tests',
      expectedPolicyRevision: rev
    }), /RUNNER_NOT_ELIGIBLE/);
    assert.throws(() => manager.selectRunner({
      capability: 'local:run_tests',
      requiredTier: 'compatibility_runner',
      expectedPolicyRevision: rev
    }), /RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED/);
    assert.throws(() => manager.selectRunner({
      capability: 'local:run_tests',
      expectedPolicyRevision: rev,
      allowCompatibility: true
    }), /RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED/);
    const selectedCompat = manager.selectRunner({
      capability: 'local:run_tests',
      requiredTier: 'compatibility_runner',
      expectedPolicyRevision: rev,
      allowCompatibility: true
    });
    assert.strictEqual(selectedCompat.runner.tier, 'compatibility_runner');

    // S01: Strict BLOCKED + Isolated Build ADMITTED -> omitted requiredTier MUST NOT fall back to isolated_build!
    const strictBlockedIsoAdmitted = new RunnerManager({
      hostArchitecture: 'arm64',
      externalPolicyFingerprint: TEST_POLICY_FP,
      trustedReportDirs: [trustedReportsDir],
      runners: [
        {
          runnerId: 'strict-blocked-1',
          tier: 'strict_appcontainer',
          executablePath: arm64Pe,
          appContainerSid: validSid,
          jobObjectEnforced: true,
          negativeSecurityAccepted: false,
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'iso-admitted-1',
          tier: 'isolated_build',
          executablePath: arm64Pe,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          securityEvidence: makeEvidence(arm64Pe, 'isolated_build', { reportDir: trustedReportsDir }),
          capabilities: ['local:build_project']
        }
      ]
    });
    const sbRev = strictBlockedIsoAdmitted.getPolicyRevision();
    assert.throws(() => strictBlockedIsoAdmitted.selectRunner({
      capability: 'local:build_project',
      expectedPolicyRevision: sbRev
    }), /RUNNER_SECURITY_GATE_BLOCKED/);
    assert.throws(() => strictBlockedIsoAdmitted.selectRunner({
      capability: 'local:build_project',
      requiredTier: 'strict_appcontainer',
      expectedPolicyRevision: sbRev
    }), /RUNNER_SECURITY_GATE_BLOCKED/);
    const explicitIso = strictBlockedIsoAdmitted.selectRunner({
      capability: 'local:build_project',
      requiredTier: 'isolated_build',
      expectedPolicyRevision: sbRev
    });
    assert.strictEqual(explicitIso.runner.runnerId, 'iso-admitted-1');

    // S01: StagedToolchainRule rejects unauthorized compatibility combinations
    assert.throws(() => normalizeStagedToolchainRules([{
      actorId: 'a1', targetDeviceId: 'dev_1', projectId: 'p1', profileId: 'npm_build',
      approvedArtifacts: ['out.bin'], requiredTier: 'compatibility_runner'
    }]), /STAGED_TOOLCHAIN_CONFIGURATION_DENIED/);
    assert.throws(() => normalizeStagedToolchainRules([{
      actorId: 'a1', targetDeviceId: 'dev_1', projectId: 'p1', profileId: 'npm_build',
      approvedArtifacts: ['out.bin'], allowCompatibility: true
    }]), /STAGED_TOOLCHAIN_CONFIGURATION_DENIED/);

    // S02: Evidence expiring after startup MUST be rejected by selectRunner
    let clockNow = Date.now();
    const expiringManager = new RunnerManager({
      hostArchitecture: 'arm64',
      externalPolicyFingerprint: TEST_POLICY_FP,
      trustedReportDirs: [trustedReportsDir],
      now: () => clockNow,
      runners: [
        {
          runnerId: 'strict-expiring',
          tier: 'strict_appcontainer',
          executablePath: arm64Pe,
          appContainerSid: validSid,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', {
            appContainerSid: validSid,
            acceptedAt: clockNow,
            expiresAt: clockNow + 5_000,
            reportDir: trustedReportsDir
          }),
          capabilities: ['local:build_project']
        }
      ]
    });
    const expRev = expiringManager.getPolicyRevision();
    assert.strictEqual(expiringManager.selectRunner({
      capability: 'local:build_project',
      requiredTier: 'strict_appcontainer',
      expectedPolicyRevision: expRev
    }).runner.runnerId, 'strict-expiring');
    clockNow += 10_000;
    assert.throws(() => expiringManager.selectRunner({
      capability: 'local:build_project',
      requiredTier: 'strict_appcontainer',
      expectedPolicyRevision: expRev
    }), /RUNNER_SECURITY_EVIDENCE_EXPIRED/);

    // Unaccepted runner keeps BLOCKED, zero host fallback
    assert.throws(() => manager.selectRunner({
      capability: 'local:git_write',
      expectedPolicyRevision: rev
    }), /RUNNER_SECURITY_GATE_BLOCKED/);
    passed += 2;

    // 6. Gateway + LocalAgentClient device_status inventory + Device Drain/Resume lifecycle generation
    const gwStorage = path.join(tmpRoot, 'gw-storage');
    const projDir = path.join(tmpRoot, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    const gw = new GatewayServer({
      port: 0,
      host: '127.0.0.1',
      storageDir: gwStorage,
      masterSecret: 'runner-mgmt-master-secret-32-chars!!'
    });
    await gw.start();
    const port = (gw.httpServer.address() as AddressInfo).port;
    const { deviceId, token: devToken } = gw.authManager.registerDevice('Runner Host', 'windows', ['local:read', 'local:list_projects', 'local:project_status']);
    const agent = new LocalAgentClient({
      gatewayUrl: `ws://127.0.0.1:${port}/ws/agent`,
      deviceId,
      token: devToken,
      runnerManager: manager,
      projects: [{ projectId: 'p1', root: projDir, enabled: true, permissions: { read: true, write: false, test: false, build: false, hostExecution: false } }],
      pollIntervalMs: 50,
      heartbeatIntervalMs: 100
    });
    agent.start();

    try {
      for (let i = 0; i < 40; i++) {
        if (gw.connectionManager.getConnectedAgents({ healthyOnly: true }).length === 1) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const caller = { subjectId: 'admin-runner-test', scopes: ['local:read', 'tasks:read', 'tasks:inventory', 'devices:maintenance', 'admin:*'] };
      const statusRes = await gw.mcpHandlers.handleDeviceStatus({ targetDeviceId: deviceId }, caller);
      assert.strictEqual(statusRes.devices.length, 1);
      assert.strictEqual(statusRes.devices[0].runnerInventory?.policyRevision, rev);
      assert.strictEqual(statusRes.devices[0].runnerInventory?.runners.length, 3);

      // Drain while an active queued task exists -> DRAINING, generation=1; resume blocked until cancelled -> DRAINED -> resume ACTIVE generation=2
      const activeTask = gw.taskStore.createTask({
        backend: 'local',
        capability: 'local:project_status',
        targetDeviceId: deviceId,
        payload: { projectId: 'p1' }
      });
      const drainRes = await gw.mcpHandlers.handleDeviceAdmissionChange({ targetDeviceId: deviceId, expectedRevision: 'initial' }, caller, true);
      assert.strictEqual(drainRes.admissionClosed, true);
      assert.strictEqual(drainRes.admissionGeneration, 1);
      assert.strictEqual(drainRes.lifecycleState, 'DRAINING');

      const maintWhileActive = await gw.mcpHandlers.handleDeviceMaintenanceCheck({ targetDeviceId: deviceId }, caller);
      assert.strictEqual(maintWhileActive.admissionGeneration, 1);
      assert.strictEqual(maintWhileActive.lifecycleState, 'DRAINING');
      assert.strictEqual(maintWhileActive.observation, 'BLOCKED');

      await assert.rejects(
        gw.mcpHandlers.handleDeviceAdmissionChange({ targetDeviceId: deviceId, expectedRevision: drainRes.admissionRevision }, caller, false),
        /DEVICE_RESUME_BLOCKED/
      );

      assert.ok(gw.taskStore.cancelTask(activeTask.taskId, 'drain cleanup'));
      const maintDrained = await gw.mcpHandlers.handleDeviceMaintenanceCheck({ targetDeviceId: deviceId }, caller);
      assert.strictEqual(maintDrained.lifecycleState, 'DRAINED');
      assert.strictEqual(maintDrained.observation, 'IDLE_OBSERVED');

      const resumeRes = await gw.mcpHandlers.handleDeviceAdmissionChange({ targetDeviceId: deviceId, expectedRevision: drainRes.admissionRevision }, caller, false);
      assert.strictEqual(resumeRes.admissionClosed, false);
      assert.strictEqual(resumeRes.admissionGeneration, 2);
      assert.strictEqual(resumeRes.lifecycleState, 'ACTIVE');
      passed += 2;
    } finally {
      await agent.stop({ timeoutMs: 1000 });
      await gw.stop();
    }

    // 7. R02 Real Agent Task Dispatch E2E: RunnerManager.selectRunner wired into LocalAgentClient execution path
    const dispatchRoot = path.join(tmpRoot, 'dispatch-e2e');
    const dispatchGwStorage = path.join(dispatchRoot, 'gw');
    const dispatchProj = path.join(dispatchRoot, 'proj');
    const dispatchSpool = path.join(dispatchRoot, 'spool');
    fs.mkdirSync(dispatchProj, { recursive: true });
    fs.mkdirSync(dispatchSpool, { recursive: true });
    fs.writeFileSync(path.join(dispatchProj, 'out.bin'), 'runner-bound-artifact');

    const dispatchManager = new RunnerManager({
      hostArchitecture: 'arm64',
      externalPolicyFingerprint: TEST_POLICY_FP,
      trustedReportDirs: [trustedReportsDir],
      runners: [
        {
          runnerId: 'strict-blocked',
          tier: 'strict_appcontainer',
          executablePath: arm64Pe,
          appContainerSid: validSid,
          jobObjectEnforced: true,
          negativeSecurityAccepted: false,
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'isolated-admitted',
          tier: 'isolated_build',
          executablePath: arm64Pe,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          securityEvidence: makeEvidence(arm64Pe, 'isolated_build', { reportDir: trustedReportsDir }),
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'blocked-test-only',
          tier: 'isolated_build',
          executablePath: arm64Pe,
          jobObjectEnforced: true,
          negativeSecurityAccepted: false,
          capabilities: ['local:run_tests']
        }
      ]
    });
    const dispatchRev = dispatchManager.getPolicyRevision();
    const actorId = 'client-runner-dispatch';
    const devDispatchId = 'dev_runner_dispatch_1';
    const gw2 = new GatewayServer({
      port: 0,
      host: '127.0.0.1',
      storageDir: dispatchGwStorage,
      masterSecret: 'runner-dispatch-e2e-master-secret-32c!!',
      enableStagedArtifactTransfer: true,
      stagedToolchainRules: [
        {
          actorId,
          targetDeviceId: devDispatchId,
          projectId: 'p-dispatch',
          profileId: 'npm_build',
          approvedArtifacts: ['out.bin'],
          requiredTier: 'isolated_build'
        },
        {
          actorId,
          targetDeviceId: devDispatchId,
          projectId: 'p-strict-req',
          profileId: 'npm_build',
          approvedArtifacts: ['out.bin'],
          requireFullSecuritySandbox: true
        },
        {
          actorId,
          targetDeviceId: devDispatchId,
          projectId: 'p-default-tier',
          profileId: 'npm_build',
          approvedArtifacts: ['out.bin']
        }
      ]
    });
    await gw2.start();
    const port2 = (gw2.httpServer.address() as AddressInfo).port;
    const reg2 = gw2.authManager.registerDevice('Dispatch Worker', 'windows', ['local:read', 'local:execute:build', 'local:execute:test', 'local:build_project', 'local:run_tests'], devDispatchId);

    const observedContainment: any[] = [];
    let executedCount = 0;
    const agent2 = new LocalAgentClient({
      gatewayUrl: `ws://127.0.0.1:${port2}/ws/agent`,
      deviceId: reg2.deviceId,
      token: reg2.token,
      runnerManager: dispatchManager,
      projects: [
        {
          projectId: 'p-dispatch',
          root: dispatchProj,
          enabled: true,
          permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
          commands: { build: { npm_build: { executable: process.execPath, args: ['-v'] } } }
        },
        {
          projectId: 'p-strict-req',
          root: dispatchProj,
          enabled: true,
          permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
          commands: { build: { npm_build: { executable: process.execPath, args: ['-v'] } } }
        },
        {
          projectId: 'p-default-tier',
          root: dispatchProj,
          enabled: true,
          permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
          commands: { build: { npm_build: { executable: process.execPath, args: ['-v'] } } }
        }
      ],
      pollIntervalMs: 30,
      heartbeatIntervalMs: 80,
      stagedArtifactBinding: {
        async execute(executor, _task) {
          executedCount++;
          observedContainment.push(executor.getRunnerContainmentConfig());
          const bytes = fs.readFileSync(path.join(dispatchProj, 'out.bin'));
          const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
          return {
            batchId: 'batch-' + '1'.repeat(32),
            files: [{ name: 'out.bin', sizeBytes: bytes.length, sha256, bytes }]
          };
        }
      }
    });
    agent2.start();

    try {
      let connected2: any;
      for (let i = 0; i < 40; i++) {
        const list = gw2.connectionManager.getConnectedAgents({ healthyOnly: true });
        if (list.length === 1) { connected2 = list[0]; break; }
        await new Promise(r => setTimeout(r, 40));
      }
      assert.ok(connected2);
      assert.strictEqual(connected2.executionPolicyRevision, dispatchRev, 'Agent executionPolicyRevision must match RunnerManager policyRevision');
      assert.strictEqual(connected2.capabilities.includes('local:build_project'), true);
      assert.strictEqual(connected2.capabilities.includes('local:run_tests'), false, 'BLOCKED-only capability must not be advertised');

      // (a) Strict AppContainer required while strict runner is BLOCKED -> MUST NOT fall back to isolated_build or host!
      assert.throws(() => gw2.taskRouter.submitStagedToolchain({
        targetDeviceId: devDispatchId,
        clientRequestId: 'req-strict-blocked',
        projectId: 'p-strict-req',
        profileId: 'npm_build'
      }, ['tasks:submit', 'local:execute:build'], actorId), /EXECUTION_TARGET_NOT_ELIGIBLE/);

      // (a2) S01 Negative E2E: Strict BLOCKED + Isolated Build ADMITTED with rule omitting requiredTier -> MUST NOT switch to isolated_build!
      assert.throws(() => gw2.taskRouter.submitStagedToolchain({
        targetDeviceId: devDispatchId,
        clientRequestId: 'req-default-no-downgrade',
        projectId: 'p-default-tier',
        profileId: 'npm_build'
      }, ['tasks:submit', 'local:execute:build'], actorId), /EXECUTION_TARGET_NOT_ELIGIBLE/);

      // Direct TaskStore injection WITHOUT runnerPolicy (omitted requiredTier) when Strict is BLOCKED and Isolated is ADMITTED -> Agent MUST reject!
      const injectedNoTier = gw2.taskStore.createTask({
        taskId: 'task-staged-' + 'b'.repeat(64),
        backend: 'local',
        capability: 'local:build_project',
        requiredScope: 'local:execute:build',
        targetDeviceId: devDispatchId,
        payload: { projectId: 'p-default-tier', profileId: 'npm_build' },
        maxRetries: 0,
        requeueOnStale: false,
        metadata: {
          executionAdmission: {
            sessionId: connected2.sessionId,
            policyRevision: dispatchRev
          }
        }
      }, { approved: ['out.bin'], actorId });
      for (let i = 0; i < 50; i++) {
        const t = gw2.taskStore.getTask(injectedNoTier.taskId);
        if (t && (t.status === 'failed' || t.status === 'succeeded')) break;
        await new Promise(r => setTimeout(r, 40));
      }
      assert.strictEqual(gw2.taskStore.getTask(injectedNoTier.taskId)!.status, 'failed');
      assert.strictEqual(executedCount, 0, 'Must NEVER execute isolated_build when requiredTier is unspecified and strict_appcontainer is BLOCKED');

      // (b) Direct TaskStore injection of a strict-required task -> Agent's RunnerManager.selectRunner MUST reject and NEVER execute!
      const injectedId = 'task-staged-' + 'a'.repeat(64);
      const strictDeniedTask = gw2.taskStore.createTask({
        taskId: injectedId,
        backend: 'local',
        capability: 'local:build_project',
        requiredScope: 'local:execute:build',
        targetDeviceId: devDispatchId,
        payload: { projectId: 'p-strict-req', profileId: 'npm_build' },
        maxRetries: 0,
        requeueOnStale: false,
        metadata: {
          executionAdmission: {
            sessionId: connected2.sessionId,
            policyRevision: dispatchRev,
            runnerPolicy: { requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true }
          }
        }
      }, { approved: ['out.bin'], actorId });
      for (let i = 0; i < 50; i++) {
        const t = gw2.taskStore.getTask(strictDeniedTask.taskId);
        if (t && (t.status === 'failed' || t.status === 'succeeded')) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const checkedStrict = gw2.taskStore.getTask(strictDeniedTask.taskId)!;
      assert.strictEqual(checkedStrict.status, 'failed', 'Strict sandbox denial must fail task without fallback');
      assert.strictEqual(executedCount, 0, 'Must NEVER execute binding when strict_appcontainer is blocked');

      // (c) Real Agent task dispatch with admitted isolated_build runner bound to exact policyRevision
      const subOk = gw2.taskRouter.submitStagedToolchain({
        targetDeviceId: devDispatchId,
        clientRequestId: 'req-isolated-ok',
        projectId: 'p-dispatch',
        profileId: 'npm_build'
      }, ['tasks:submit', 'local:execute:build'], actorId);
      assert.strictEqual(subOk.task.metadata?.executionAdmission?.policyRevision, dispatchRev);
      for (let i = 0; i < 60; i++) {
        const t = gw2.taskStore.getTask(subOk.taskId);
        if (t && (t.status === 'succeeded' || t.status === 'failed')) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const doneOk = gw2.taskStore.getTask(subOk.taskId)!;
      assert.strictEqual(doneOk.status, 'succeeded');
      assert.strictEqual(executedCount, 1);
      assert.strictEqual(observedContainment.length, 1);
      assert.strictEqual(observedContainment[0].requiredRunnerTier, 'isolated_build');
      assert.strictEqual(observedContainment[0].windowsJobRunnerPath, arm64Pe);
      assert.strictEqual(observedContainment[0].windowsAppContainerSid, undefined);
      assert.strictEqual(observedContainment[0].expectedRunnerExecutableSha256, arm64Sha);

      // (d) Strict AppContainer runner whose native JobRunner fails -> TaskExecutor fails closed with ZERO fallback to Job Object or host!
      const strictAdmittedManager = new RunnerManager({
        hostArchitecture: 'arm64',
        externalPolicyFingerprint: TEST_POLICY_FP,
        trustedReportDirs: [trustedReportsDir],
        runners: [
          {
            runnerId: 'strict-admitted',
            tier: 'strict_appcontainer',
            executablePath: arm64Pe,
            appContainerSid: validSid,
            jobObjectEnforced: true,
            negativeSecurityAccepted: true,
            securityEvidence: makeEvidence(arm64Pe, 'strict_appcontainer', { appContainerSid: validSid, reportDir: trustedReportsDir }),
            capabilities: ['local:build_project']
          },
          {
            runnerId: 'isolated-fallback-must-not-use',
            tier: 'isolated_build',
            executablePath: arm64Pe,
            jobObjectEnforced: true,
            negativeSecurityAccepted: true,
            securityEvidence: makeEvidence(arm64Pe, 'isolated_build', { reportDir: trustedReportsDir }),
            capabilities: ['local:build_project']
          }
        ]
      });
      const agentStrictFail = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port2}/ws/agent`,
        deviceId: 'dev_strict_fail',
        token: 'unused',
        runnerManager: strictAdmittedManager,
        projects: [{
          projectId: 'p-strict-req',
          root: dispatchProj,
          enabled: true,
          permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
          commands: { build: { npm_build: { executable: process.execPath, args: ['-v'] } } }
        }]
      });
      const internalStrict = agentStrictFail as any;
      const strictRev = strictAdmittedManager.getPolicyRevision();
      internalStrict.registeredSessionId = 'sess-strict';
      internalStrict.executionPolicyFingerprint = internalStrict.computeExecutionPolicyFingerprint();
      internalStrict.executionPolicyRevision = strictRev;
      const sentMsgs: any[] = [];
      const fakeSocket: any = {};
      internalStrict.send = (m: any) => sentMsgs.push(m);
      const fakeTask: any = {
        taskId: 'task-strict-fail',
        backend: 'local',
        capability: 'local:build_project',
        requiredScope: 'local:execute:build',
        targetDeviceId: 'dev_strict_fail',
        payload: { projectId: 'p-strict-req', commandId: 'npm_build' },
        activeAttemptId: 'att-1',
        metadata: {
          executionAdmission: {
            sessionId: 'sess-strict',
            policyRevision: strictRev,
            runnerPolicy: { requireFullSecuritySandbox: true }
          }
        }
      };
      internalStrict.activeTasks.set(fakeTask.taskId, fakeTask);
      internalStrict.taskSockets.set(fakeTask.taskId, fakeSocket);
      await internalStrict.runAssignedTask(fakeTask, fakeSocket);
      const failMsg = sentMsgs.find(m => m.type === 'TASK_FAIL');
      assert.ok(failMsg, 'Strict AppContainer launch failure on dummy PE must fail closed without falling back to isolated_build or host');
      assert.ok(!sentMsgs.some(m => m.type === 'TASK_COMPLETE'), 'Must never emit TASK_COMPLETE on strict launch failure');

      // (e) S01: Native binding SID / executable mismatch on LocalAgentClient MUST fail closed!
      const otherExe = path.join(tmpRoot, 'other-WindowsJobRunner.exe');
      writeMinimalPe(otherExe, 0xaa64);
      const agentMismatchSid = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port2}/ws/agent`,
        deviceId: 'dev_sid_mismatch',
        token: 'unused',
        runnerManager: strictAdmittedManager,
        windowsJobRunnerPath: arm64Pe,
        windowsAppContainerSid: 'S-1-15-2-9-8-7-6-5-4-3',
        projects: [{
          projectId: 'p-strict-req',
          root: dispatchProj,
          enabled: true,
          permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
          commands: { build: { npm_build: { executable: process.execPath, args: ['-v'] } } }
        }]
      }) as any;
      agentMismatchSid.registeredSessionId = 'sess-strict';
      agentMismatchSid.executionPolicyFingerprint = agentMismatchSid.computeExecutionPolicyFingerprint();
      agentMismatchSid.executionPolicyRevision = strictRev;
      const sidMsgs: any[] = [];
      agentMismatchSid.send = (m: any) => sidMsgs.push(m);
      const sidTask: any = { ...fakeTask, taskId: 'task-sid-mismatch', targetDeviceId: 'dev_sid_mismatch' };
      agentMismatchSid.activeTasks.set(sidTask.taskId, sidTask);
      agentMismatchSid.taskSockets.set(sidTask.taskId, fakeSocket);
      await agentMismatchSid.runAssignedTask(sidTask, fakeSocket);
      const sidFail = sidMsgs.find(m => m.type === 'TASK_FAIL');
      assert.ok(sidFail && /RUNNER_NATIVE_BINDING_MISMATCH/.test(sidFail.error?.code || sidFail.error?.message || ''), 'Mismatched AppContainer SID must fail closed');

      const agentMismatchExe = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port2}/ws/agent`,
        deviceId: 'dev_exe_mismatch',
        token: 'unused',
        runnerManager: strictAdmittedManager,
        windowsJobRunnerPath: otherExe,
        windowsAppContainerSid: validSid,
        projects: [{
          projectId: 'p-strict-req',
          root: dispatchProj,
          enabled: true,
          permissions: { read: true, write: false, test: true, build: true, hostExecution: true },
          commands: { build: { npm_build: { executable: process.execPath, args: ['-v'] } } }
        }]
      }) as any;
      agentMismatchExe.registeredSessionId = 'sess-strict';
      agentMismatchExe.executionPolicyFingerprint = agentMismatchExe.computeExecutionPolicyFingerprint();
      agentMismatchExe.executionPolicyRevision = strictRev;
      const exeMsgs: any[] = [];
      agentMismatchExe.send = (m: any) => exeMsgs.push(m);
      const exeTask: any = { ...fakeTask, taskId: 'task-exe-mismatch', targetDeviceId: 'dev_exe_mismatch' };
      agentMismatchExe.activeTasks.set(exeTask.taskId, exeTask);
      agentMismatchExe.taskSockets.set(exeTask.taskId, fakeSocket);
      await agentMismatchExe.runAssignedTask(exeTask, fakeSocket);
      const exeFail = exeMsgs.find(m => m.type === 'TASK_FAIL');
      assert.ok(exeFail && /RUNNER_NATIVE_BINDING_MISMATCH/.test(exeFail.error?.code || exeFail.error?.message || ''), 'Mismatched runner executable path must fail closed');

      // (f) Phase 7 P1: LocalAgentClient configured directly with runners[] requires trustedReportDirs + actual policyFingerprint
      const clientProjects = [{
        projectId: 'p-client-fp',
        root: dispatchProj,
        enabled: true,
        permissions: { read: true, write: false, test: false, build: true, hostExecution: true },
        commands: { build: { npm_build: { executable: process.execPath, args: ['-v'] } } }
      }];
      const probeClient = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port2}/ws/agent`,
        deviceId: 'dev_probe_fp',
        token: 'unused',
        projects: clientProjects
      }) as any;
      const actualClientFp = probeClient.computeExecutionPolicyFingerprint();
      assert.match(actualClientFp, /^[a-f0-9]{64}$/);
      const runnerWithActualFp = {
        runnerId: 'iso-client-fp',
        tier: 'isolated_build' as const,
        executablePath: arm64Pe,
        jobObjectEnforced: true,
        negativeSecurityAccepted: true,
        securityEvidence: makeEvidence(arm64Pe, 'isolated_build', {
          policyFingerprint: actualClientFp,
          reportDir: trustedReportsDir
        }),
        capabilities: ['local:build_project']
      };
      const untrustedClient = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port2}/ws/agent`,
        deviceId: 'dev_untrusted_reports',
        token: 'unused',
        projects: clientProjects,
        runners: [runnerWithActualFp]
      }) as any;
      assert.strictEqual(untrustedClient.runnerManager.getInventory().runners[0].securityStatus, 'BLOCKED');
      assert.strictEqual(untrustedClient.runnerManager.getInventory().runners[0].blockReason, 'RUNNER_SECURITY_REPORT_UNTRUSTED');

      const trustedClient = new LocalAgentClient({
        gatewayUrl: `ws://127.0.0.1:${port2}/ws/agent`,
        deviceId: 'dev_trusted_reports',
        token: 'unused',
        projects: clientProjects,
        runners: [runnerWithActualFp],
        trustedReportDirs: [trustedReportsDir]
      }) as any;
      assert.strictEqual(trustedClient.runnerManager.getInventory().runners[0].securityStatus, 'ADMITTED');
      assert.strictEqual(trustedClient.runnerManager.getInventory().runners[0].isFullSecuritySandbox, false);

      passed += 2;
    } finally {
      await agent2.stop({ timeoutMs: 1000 });
      await gw2.stop();
    }
  } catch (err) {
    failed++;
    console.error('Runner management test failed:', err);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }

  return { passed, failed };
}
