import { runWindowsServiceStandardizationUnitTests } from './unit/windows-service-standardization.test';
import { runIssue31BootRecoveryUnitTests } from './unit/issue31-boot-recovery.test';
import { runR06RecoveryDeploymentPreflightTests } from './integration/r06-recovery-deployment-preflight.test';

async function main() {
  console.log('R06 Recovery & Deployment Preflight verification: ' + process.platform + '/' + process.arch + ' ' + process.version);
  let passed = 0, failed = 0;
  for (const suite of [
    runWindowsServiceStandardizationUnitTests,
    runIssue31BootRecoveryUnitTests,
    runR06RecoveryDeploymentPreflightTests
  ]) {
    const result = await suite();
    passed += result.passed;
    failed += result.failed;
    console.log(suite.name + ': ' + JSON.stringify(result));
  }
  console.log('R06 total: ' + JSON.stringify({ passed, failed }));
  await new Promise(resolve => setTimeout(resolve, 300));
  process.exit(failed === 0 && passed > 0 ? 0 : 1);
}

main().catch(err => { console.error(err); process.exit(1); });
