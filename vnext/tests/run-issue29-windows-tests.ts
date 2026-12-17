import { runWindowsServiceStandardizationUnitTests } from './unit/windows-service-standardization.test';
import { runConnectionLifecycleFencingTests } from './integration/connection-lifecycle-fencing.test';
import { runIssue29WatchdogLifecycleTests } from './integration/issue29-watchdog-lifecycle.test';
import { runWindowsServiceDaemonIntegrationTests } from './integration/windows-service-daemon.test';

async function main() {
  if (process.platform !== 'win32') throw new Error('Native Windows verification requires Windows');
  console.log('Issue #29 isolated verification: ' + process.platform + '/' + process.arch + ' ' + process.version);
  let passed = 0, failed = 0;
  for (const suite of [runWindowsServiceStandardizationUnitTests, runConnectionLifecycleFencingTests, runIssue29WatchdogLifecycleTests, runWindowsServiceDaemonIntegrationTests]) {
    const result = await suite();
    passed += result.passed;
    failed += result.failed;
    console.log(suite.name + ': ' + JSON.stringify(result));
  }
  console.log('Issue #29 total: ' + JSON.stringify({ passed, failed }));
  await new Promise(resolve => setTimeout(resolve, 300));
  process.exit(failed === 0 && passed > 0 ? 0 : 1);
}

main().catch(err => { console.error(err); process.exit(1); });
