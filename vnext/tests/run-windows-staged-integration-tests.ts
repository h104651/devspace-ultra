import { runGitNetworkE2ETests } from './integration/git-network-e2e.test';
import { runLargeArtifactE2ETests } from './integration/large-artifact-e2e.test';

async function main() {
  if (process.platform !== 'win32') throw new Error('WINDOWS_STAGED_INTEGRATION_REQUIRED');
  const git = await runGitNetworkE2ETests();
  console.log('WINDOWS_GIT_NETWORK_E2E', JSON.stringify(git));
  const artifact = await runLargeArtifactE2ETests();
  console.log('WINDOWS_LARGE_ARTIFACT_E2E', JSON.stringify(artifact));
  if (git.failed !== 0 || git.passed !== 9 || artifact.failed !== 0 || artifact.passed !== 12) {
    throw new Error('WINDOWS_STAGED_INTEGRATION_FAILED');
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
