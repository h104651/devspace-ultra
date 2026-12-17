import { runAuthUnitTests } from './unit/auth.test';
import { runScopesUnitTests } from './unit/scopes.test';
import { runTaskStateUnitTests } from './unit/task-state.test';
import { runTaskAttemptMigrationTests } from './unit/task-attempt-migration.test';
import { runTaskLogRetentionUnitTests } from './unit/task-log-retention.test';
import { runRedactorUnitTests } from './unit/redactor.test';
import { runPathSanitizerUnitTests } from './unit/path-sanitizer.test';
import { runArtifactsUnitTests } from './unit/artifacts.test';
import { runProjectRegistryUnitTests } from './unit/project-registry.test';
import { runEnvironmentProbeUnitTests } from './unit/environment-probe.test';
import { runOfflineRunnerPlanTests } from './unit/offline-runner-plan.test';
import { runDeviceStatusLiveCapabilitiesUnitTests } from './unit/device-status-live-capabilities.test';
import { runLocalFastToolsBoundedResultTests } from './unit/local-fast-tools-bounded-result.test';
import { runGatewayFlowIntegrationTests } from './integration/gateway-flow.test';
import { runLargeArtifactE2ETests } from './integration/large-artifact-e2e.test';
import { runGitNetworkE2ETests } from './integration/git-network-e2e.test';
import { runRunnerManagementUnitTests } from './unit/runner-management.test';
import { runKaggleIntegrationTests } from './integration/kaggle-mock.test';
import { runKaggleLegacyRecoveryTests } from './integration/kaggle-legacy-recovery.test';
import { runSwarmIntegrationTests } from './integration/swarm.test';
import { runStaleRecoveryIntegrationTests } from './integration/stale-recovery.test';
import { runIdempotencyIntegrationTests } from './integration/idempotency.test';
import { runRemoteMcpHttpTests } from './integration/remote-mcp-http.test';
import { runAgentLifecycleDurabilityTests } from './integration/agent-lifecycle-durability.test';
import { runLocalProjectRoutingIntegrationTests } from './integration/local-project-routing.test';
import { runLocalWorkspaceDiscoveryIntegrationTests } from './integration/local-workspace-discovery.test';
import { runSecurityTests } from './security/security.test';
import { runBootstrapTokenSecurityTests } from './security/bootstrap-token-security.test';
import { runMultiDeviceRoutingTests } from './integration/multi-device-routing.test';
import { runInventoryTasksUnitTests } from './unit/inventory-tasks.test';
import { runWorkflowDeploymentGateTests } from './unit/workflow-deployment-gate.test';
import { runWindowsServiceStandardizationUnitTests } from './unit/windows-service-standardization.test';
import { runWindowsServiceDaemonIntegrationTests } from './integration/windows-service-daemon.test';
import { runWorkersRuntimeTests } from './cloudflare/workers-runtime.test';
import { runWorkerRoutingRecoveryTests } from './cloudflare/worker-routing-recovery.test';
import { runRemoteTaskWaitProductionTests } from './cloudflare/remote-task-wait-production.test';
import { runTaskDurablePersistenceTests } from './cloudflare/task-durable-persistence.test';
import { runChatSwarmBrowserE2ETests } from './cloudflare/chat-swarm-browser-e2e.test';
import { runChatSwarmStorageEfficiencyTests } from './cloudflare/chat-swarm-storage-efficiency.test';
import { runColdStartStorageEfficiencyTests } from './cloudflare/cold-start-storage-efficiency.test';
import { runMcpInsufficientScopeTests } from './cloudflare/mcp-insufficient-scope.test';
import { runR2CostGuardTests } from './cloudflare/r2-cost-guard.test';
import { runOAuthTests } from './oauth/oauth.test';
import { runMcp2026Tests } from './mcp/mcp-2026.test';
import { runKaggleProjectTests } from './integration/kaggle-project.test';
import { runKaggleWorkspaceTests } from './integration/kaggle-workspace.test';
import { runKaggleDatasetFileTests } from './integration/kaggle-dataset-file.test';
import { runKaggleDurableReconciliationTests } from './integration/kaggle-durable-reconciliation.test';
import { runConnectionLifecycleFencingTests } from './integration/connection-lifecycle-fencing.test';
import { runIssue29WatchdogLifecycleTests } from './integration/issue29-watchdog-lifecycle.test';
import { runIssue31BootRecoveryUnitTests } from './unit/issue31-boot-recovery.test';
import { runIssue31GatewayRecoveryTests } from './integration/issue31-gateway-recovery.test';
import { runIssue31LocalRecoveryAndShutdownTests } from './integration/issue31-local-recovery-and-shutdown.test';
import { runR06RecoveryDeploymentPreflightTests } from './integration/r06-recovery-deployment-preflight.test';

async function main() {
  console.log('====================================================');
  console.log('       DevSpace Ultra — Automated Test Suite        ');
  console.log('====================================================\n');
  let totalPassed = 0;
  let totalFailed = 0;

  const suites: Array<{ name: string; runner: () => Promise<{ passed: number; failed: number }> }> = [
    { name: 'Unit: Auth & Token Management', runner: runAuthUnitTests },
    { name: 'Unit: Scopes & Permissions', runner: runScopesUnitTests },
    { name: 'Unit: Task State & Transitions', runner: runTaskStateUnitTests },
    { name: 'Unit: Legacy In-Flight Attempt Migration', runner: runTaskAttemptMigrationTests },
    { name: 'Unit: Bounded Task Log Retention', runner: runTaskLogRetentionUnitTests },
    { name: 'Unit: Secret & PII Redactor', runner: runRedactorUnitTests },
    { name: 'Unit: Path Sanitizer & Sandbox', runner: runPathSanitizerUnitTests },
    { name: 'Unit: Artifacts & Integrity', runner: runArtifactsUnitTests },
    { name: 'Unit: Local Project Registry & Path Security', runner: runProjectRegistryUnitTests },
    { name: 'Unit: Local Agent Environment Probe Capabilities', runner: runEnvironmentProbeUnitTests },
    { name: 'Unit: Offline Runner Profile Planner', runner: runOfflineRunnerPlanTests },
    { name: 'Unit: Device Status Live Capabilities & Eligibility', runner: runDeviceStatusLiveCapabilitiesUnitTests },
    { name: 'Unit: Local Fast Tools Bounded Direct Results', runner: runLocalFastToolsBoundedResultTests },
    { name: 'Protocol: MCP 2026-07-28 Wire Validation', runner: runMcp2026Tests },
    { name: 'Integration: Gateway Flow (REST + WS Agent)', runner: runGatewayFlowIntegrationTests },
    { name: 'Integration: Large Artifact E2E (Node WS + Async Spool)', runner: runLargeArtifactE2ETests },
    { name: 'Integration: Phase 5 Git Network E2E (TLS Smart-HTTP + CAS)', runner: runGitNetworkE2ETests },
    { name: 'Unit: Phase 6 Runner Inventory, Security Gate & Drain Lifecycle', runner: runRunnerManagementUnitTests },
    { name: 'Integration: Remote MCP Transport (HTTP POST /mcp)', runner: runRemoteMcpHttpTests },
    { name: 'Integration: Agent Lifecycle & Durability', runner: runAgentLifecycleDurabilityTests },
    { name: 'Integration: Local Multi-Project Named Routing', runner: runLocalProjectRoutingIntegrationTests },
    { name: 'Integration: Multi-Device Targeted Routing & Registration', runner: runMultiDeviceRoutingTests },
    { name: 'Integration: Local Workspace Discovery & Nested Operations', runner: runLocalWorkspaceDiscoveryIntegrationTests },
    { name: 'Integration: Kaggle Mock Backend', runner: runKaggleIntegrationTests },
    { name: 'Integration: Pre-Migration Kaggle Restart Recovery', runner: runKaggleLegacyRecoveryTests },
    { name: 'Integration: Kaggle Persistent Project Control v1', runner: runKaggleProjectTests },
    { name: 'Integration: Kaggle Large Project Workspace Mode', runner: runKaggleWorkspaceTests },
    { name: 'Integration: Kaggle Dataset File Direct Read', runner: runKaggleDatasetFileTests },
    { name: 'Integration: Kaggle Durable Persistence & Cold-Start Reconcile', runner: runKaggleDurableReconciliationTests },
    { name: 'Integration: Chat Swarm & Wake Bridge', runner: runSwarmIntegrationTests },
    { name: 'Integration: Stale Task Recovery', runner: runStaleRecoveryIntegrationTests },
    { name: 'Integration: Idempotency & Replays', runner: runIdempotencyIntegrationTests },
    { name: 'Cloudflare: Workers Runtime & SQLite DO & R2 Adapter', runner: runWorkersRuntimeTests },
    { name: 'Cloudflare: Non-destructive Recovery Singleton Routing', runner: runWorkerRoutingRecoveryTests },
    { name: 'Cloudflare: Production remote_task_wait MCP Surface', runner: runRemoteTaskWaitProductionTests },
    { name: 'Cloudflare: Durable Task Execution Metadata Persistence', runner: runTaskDurablePersistenceTests },
    { name: 'Cloudflare: R2 Cost Guard & Hard Quota Limits', runner: runR2CostGuardTests },
    { name: 'Cloudflare: Browser Swarm E2E & DO Restart', runner: runChatSwarmBrowserE2ETests },
    { name: 'Cloudflare: Chat Swarm Durable Storage Efficiency', runner: runChatSwarmStorageEfficiencyTests },
    { name: 'Cloudflare: Cold-Start Storage Efficiency & Lazy History', runner: runColdStartStorageEfficiencyTests },
    { name: 'Cloudflare: MCP OAuth Insufficient-Scope Step-Up', runner: runMcpInsufficientScopeTests },
    { name: 'Cloudflare: OAuth 2.1 & Protected Resource Metadata', runner: runOAuthTests },
    { name: 'Security: Zero Trust, Injections, Shell & Rate Limits', runner: runSecurityTests },
    { name: 'Security: Bootstrap Token Security & Redaction', runner: runBootstrapTokenSecurityTests },
    { name: 'Unit: Read-Only Task Inventory & Preflight Verification', runner: runInventoryTasksUnitTests },
    { name: 'Unit: GitHub Actions Deployment Gate & Authorization', runner: runWorkflowDeploymentGateTests },
    { name: 'Unit: Windows Agent Service Standardization & Security', runner: runWindowsServiceStandardizationUnitTests },
    { name: 'Integration: Connection Lifecycle & Fencing (T01-T24)', runner: runConnectionLifecycleFencingTests },
    { name: 'Integration: Issue #29 Watchdog & Session Lifecycle', runner: runIssue29WatchdogLifecycleTests },
    { name: 'Integration: Windows Service Daemon & IPC Lifecycle', runner: runWindowsServiceDaemonIntegrationTests },
    { name: 'Unit: Issue #31 Boot Identity & Process Identity', runner: runIssue31BootRecoveryUnitTests },
    { name: 'Integration: Issue #31 Gateway Recovery Authority (DO + Node)', runner: runIssue31GatewayRecoveryTests },
    { name: 'Integration: Issue #31 Local Recovery Transaction & Shutdown', runner: runIssue31LocalRecoveryAndShutdownTests },
    { name: 'Integration: R06 Recovery Backup Root Preflight & Health Monitor', runner: runR06RecoveryDeploymentPreflightTests }
  ];

  for (const suite of suites) {
    const startTime = Date.now();
    process.stdout.write(`▶ Running ${suite.name.padEnd(55)} `);
    try {
      const result = await suite.runner();
      const duration = Date.now() - startTime;
      totalPassed += result.passed;
      totalFailed += result.failed;
      console.log(result.failed === 0 ? `\x1b[32mPASS\x1b[0m (${result.passed} tests, ${duration}ms)` : `\x1b[31mFAIL\x1b[0m (${result.passed} passed, ${result.failed} failed, ${duration}ms)`);
    } catch (err: any) {
      totalFailed++;
      console.log(`\x1b[31mERROR\x1b[0m: ${err.message}`);
    }
  }

  console.log('\n====================================================');
  console.log(`Total Tests Passed: ${totalPassed}`);
  console.log(`Total Tests Failed: ${totalFailed}`);
  console.log('====================================================');
  if (totalFailed > 0) {
    process.exit(1);
  }
  console.log('\x1b[32mAll test suites passed successfully!\x1b[0m\n');
  // Allow pending handle closures (sockets/servers) to flush through libuv on Windows
  await new Promise(resolve => setTimeout(resolve, 300));
  process.exit(0);
}

main().catch(err => { console.error('Fatal error during test run:', err); process.exit(1); });
