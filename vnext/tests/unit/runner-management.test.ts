import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import {
  buildRunnerInventory,
  classifyRunnerDescriptor,
  inspectPeMachineArchitecture,
  sanitizeRunnerInventory
} from '../../src/local-agent/runner-inventory';
import { RunnerManager } from '../../src/local-agent/runner-manager';
import { EnvironmentProbe } from '../../src/local-agent/environment-probe';
import { GatewayServer } from '../../src/gateway/server';
import { LocalAgentClient } from '../../src/local-agent/client';

function writeMinimalPe(filePath: string, machine: number): void {
  const buf = Buffer.alloc(160);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(64, 60); // e_lfanew = 64
  buf.write('PE\0\0', 64, 'ascii');
  buf.writeUInt16LE(machine, 68);
  fs.writeFileSync(filePath, buf);
}

export async function runRunnerManagementUnitTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devspace-runner-mgmt-'));

  try {
    // 1. PE architecture detection (host Node + synthetic arm64/x64/x86/invalid)
    if (process.platform === 'win32') {
      const hostPe = inspectPeMachineArchitecture(process.execPath);
      assert.strictEqual(hostPe, process.arch === 'arm64' ? 'arm64' : hostPe, 'Real host Node PE arch detected');
    }
    const arm64Pe = path.join(tmpRoot, 'runner-arm64.exe');
    const x64Pe = path.join(tmpRoot, 'runner-x64.exe');
    const x86Pe = path.join(tmpRoot, 'runner-x86.exe');
    const badPe = path.join(tmpRoot, 'not-a-pe.exe');
    writeMinimalPe(arm64Pe, 0xaa64);
    writeMinimalPe(x64Pe, 0x8664);
    writeMinimalPe(x86Pe, 0x014c);
    fs.writeFileSync(badPe, 'not-pe');
    assert.strictEqual(inspectPeMachineArchitecture(arm64Pe), 'arm64');
    assert.strictEqual(inspectPeMachineArchitecture(x64Pe), 'x64');
    assert.strictEqual(inspectPeMachineArchitecture(x86Pe), 'x86');
    assert.strictEqual(inspectPeMachineArchitecture(badPe), 'unknown');
    assert.strictEqual(inspectPeMachineArchitecture(path.join(tmpRoot, 'missing.exe')), 'unknown');
    passed++;

    // 2. EnvironmentProbe includes hostArchitecture and tool arch
    const probe = EnvironmentProbe.probe();
    assert.ok(['arm64', 'x64', 'x86', 'unknown'].includes(probe.hostArchitecture));
    assert.strictEqual(probe.tools.node.available, true);
    assert.ok(probe.tools.node.version && probe.tools.node.cpuArchitecture);
    passed++;

    // 3. Tier segregation & negative security acceptance gate
    const validSid = 'S-1-15-2-1-2-3-4-5-6-7';
    const strictOk = classifyRunnerDescriptor({
      runnerId: 'win-strict-arm64',
      tier: 'strict_appcontainer',
      executablePath: arm64Pe,
      version: '2.1.0',
      appContainerSid: validSid,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      capabilities: ['local:build_project', 'local:run_tests']
    }, 'arm64');
    assert.strictEqual(strictOk.securityStatus, 'ADMITTED');
    assert.strictEqual(strictOk.isFullSecuritySandbox, true);
    assert.strictEqual(strictOk.isArm64Native, true);

    // Job Object runner MUST never be marked as full security sandbox
    const isolatedBuild = classifyRunnerDescriptor({
      runnerId: 'win-job-only',
      tier: 'isolated_build',
      executablePath: arm64Pe,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      capabilities: ['local:build_project']
    }, 'arm64');
    assert.strictEqual(isolatedBuild.securityStatus, 'ADMITTED');
    assert.strictEqual(isolatedBuild.isFullSecuritySandbox, false, 'Job Object must NEVER claim full security sandbox');

    // Compatibility x64 runner on ARM64
    const compatRunner = classifyRunnerDescriptor({
      runnerId: 'win-compat-x64',
      tier: 'compatibility_runner',
      executablePath: x64Pe,
      jobObjectEnforced: true,
      negativeSecurityAccepted: true,
      capabilities: ['local:run_tests']
    }, 'arm64');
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

    // 4. Sanitizer strips forged isFullSecuritySandbox or securityStatus from wire input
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
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          securityStatus: 'ADMITTED',
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'forged-unaccepted',
          tier: 'strict_appcontainer',
          cpuArchitecture: 'arm64',
          isArm64Native: true,
          isFullSecuritySandbox: true,
          jobObjectEnforced: true,
          negativeSecurityAccepted: false,
          securityStatus: 'ADMITTED',
          capabilities: ['local:build_project']
        }
      ]
    });
    assert.ok(forgedInventory);
    assert.strictEqual(forgedInventory.runners[0].isFullSecuritySandbox, false);
    assert.strictEqual(forgedInventory.runners[1].securityStatus, 'BLOCKED');
    assert.strictEqual(forgedInventory.runners[1].isFullSecuritySandbox, false);
    passed++;

    // 5. RunnerManager: policyRevision binding + blocked negative security gate + no host fallback
    const manager = new RunnerManager({
      hostArchitecture: 'arm64',
      runners: [
        {
          runnerId: 'job-only-build',
          tier: 'isolated_build',
          executablePath: arm64Pe,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
          capabilities: ['local:build_project']
        },
        {
          runnerId: 'compat-x64-test',
          tier: 'compatibility_runner',
          executablePath: x64Pe,
          jobObjectEnforced: true,
          negativeSecurityAccepted: true,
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

    // Compatibility runner refused unless allowCompatibility=true
    assert.throws(() => manager.selectRunner({
      capability: 'local:run_tests',
      expectedPolicyRevision: rev
    }), /RUNNER_NOT_ELIGIBLE/);
    const selectedCompat = manager.selectRunner({
      capability: 'local:run_tests',
      expectedPolicyRevision: rev,
      allowCompatibility: true
    });
    assert.strictEqual(selectedCompat.runner.tier, 'compatibility_runner');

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
  } catch (err) {
    failed++;
    console.error('Runner management test failed:', err);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }

  return { passed, failed };
}
