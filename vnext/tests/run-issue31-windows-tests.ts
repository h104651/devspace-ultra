import { runIssue31BootRecoveryUnitTests } from './unit/issue31-boot-recovery.test';
import { runIssue31GatewayRecoveryTests } from './integration/issue31-gateway-recovery.test';
import { runIssue31LocalRecoveryAndShutdownTests } from './integration/issue31-local-recovery-and-shutdown.test';
import { runR06RecoveryDeploymentPreflightTests } from './integration/r06-recovery-deployment-preflight.test';

async function main() {
  if (process.platform !== 'win32') throw new Error('Native Windows verification requires Windows');
  console.log('Issue #31 isolated verification: ' + process.platform + '/' + process.arch + ' ' + process.version);
  let passed = 0, failed = 0;
  for (const suite of [
    runIssue31BootRecoveryUnitTests,
    runIssue31GatewayRecoveryTests,
    runIssue31LocalRecoveryAndShutdownTests,
    runR06RecoveryDeploymentPreflightTests
  ]) {
    const result = await suite();
    passed += result.passed;
    failed += result.failed;
    console.log(suite.name + ': ' + JSON.stringify(result));
  }
  console.log('Issue #31 total: ' + JSON.stringify({ passed, failed }));
  await new Promise(resolve => setTimeout(resolve, 300));
  process.exit(failed === 0 && passed > 0 ? 0 : 1);
}

main().catch(err => { console.error(err); process.exit(1); });
