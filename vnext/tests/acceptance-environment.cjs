const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PACKAGE_NAME_RE = /^DevSpace\.(?:CI|Local)\.[a-f0-9]{32}$/;

function assertAuthorizedAcceptanceEnv() {
  assert.equal(process.platform, 'win32');
  const isGithubActions = process.env.GITHUB_ACTIONS === 'true';
  const isGithubHosted = process.env.RUNNER_ENVIRONMENT === 'github-hosted';
  const isLocalOptIn = process.env.DSU_LOCAL_ACCEPTANCE === '1';

  if (isGithubActions && isGithubHosted && !isLocalOptIn) {
    return 'github-hosted';
  }
  if (isLocalOptIn && !isGithubActions && !isGithubHosted) {
    assert.equal(process.arch, 'arm64', 'Local acceptance mode requires native ARM64 Node.js');
    const localTemp = process.env.DSU_LOCAL_ACCEPTANCE_TEMP;
    assert.ok(localTemp && path.isAbsolute(localTemp) && fs.statSync(localTemp).isDirectory(),
      'DSU_LOCAL_ACCEPTANCE_TEMP directory required');
    return 'local-arm64';
  }
  throw new Error('ACCEPTED_ENVIRONMENT_DENIED: Requires GitHub-hosted CI or explicit DSU_LOCAL_ACCEPTANCE=1.');
}

module.exports = { PACKAGE_NAME_RE, assertAuthorizedAcceptanceEnv };
