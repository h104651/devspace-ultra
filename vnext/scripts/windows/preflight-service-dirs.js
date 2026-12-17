const fs = require('fs');
const path = require('path');
const { resolveConfiguration, loadDotEnvFile } = require('./service-config');
const { assertPrivateDirectory, assertSafeMissingDirectoryParent } = require('./ipc-security');
const { resolveServiceDirectories, assertSafeLockDirectory, assertSafeBackupRoot } = require('./recovery-transaction');

function parseArgs(argv) {
  const opts = { createMissing: false, json: false, passthrough: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--create-missing') {
      opts.createMissing = true;
    } else if (a === '--json') {
      opts.json = true;
    } else {
      opts.passthrough.push(a);
      if (['--release-dir', '--config-dir', '--log-dir', '--env-file', '--service-config', '--shutdown-timeout-ms'].includes(a) && argv[i + 1]) {
        opts.passthrough.push(argv[i + 1]);
        i++;
      }
    }
  }
  return opts;
}

function inspectOrPrepareDirectory(targetPath, kind, createMissing) {
  const resolved = path.resolve(targetPath);
  let exists = false;
  try {
    fs.lstatSync(resolved);
    exists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  if (exists) {
    if (kind === 'lockDir') {
      assertSafeLockDirectory(resolved);
    } else if (kind === 'backupRoot') {
      assertSafeBackupRoot(resolved, false);
    } else {
      assertPrivateDirectory(resolved, false);
    }
    return { path: resolved, exists: true, created: false, status: 'VERIFIED' };
  }

  if (createMissing) {
    if (kind === 'lockDir') {
      assertSafeLockDirectory(resolved);
    } else if (kind === 'backupRoot') {
      assertSafeBackupRoot(resolved, true);
    } else {
      assertPrivateDirectory(resolved, true);
    }
    return { path: resolved, exists: true, created: true, status: 'CREATED_PROTECTED' };
  }

  assertSafeMissingDirectoryParent(resolved);
  return { path: resolved, exists: false, created: false, status: 'MISSING_SAFE_TO_CREATE' };
}

function preflightServiceDirectories(options = {}) {
  const createMissing = !!options.createMissing;
  const cfg = options.cfg || resolveConfiguration(options.argv || []);
  const fileEnv = options.fileEnv || loadDotEnvFile(cfg.envPath, cfg.releaseDir);
  const dirs = resolveServiceDirectories({
    controlDir: options.controlDir,
    lockDir: options.lockDir,
    backupRoot: options.backupRoot,
    processEnv: options.processEnv || process.env,
    fileEnv
  });

  const checks = {};
  const specs = [
    { key: 'controlDir', errorCode: 'IPC_ACL_INVALID_CONTROL_DIR', target: dirs.controlDir },
    { key: 'lockDir', errorCode: 'IPC_ACL_INVALID_LOCK_DIR', target: dirs.lockDir },
    { key: 'backupRoot', errorCode: 'IPC_ACL_INVALID_BACKUP_DIR', target: dirs.backupRoot }
  ];

  for (const spec of specs) {
    try {
      checks[spec.key] = inspectOrPrepareDirectory(spec.target, spec.key, createMissing);
    } catch (err) {
      return {
        ok: false,
        errorCode: spec.errorCode,
        failedDirectory: spec.key,
        failedPath: spec.target,
        error: `${spec.errorCode}: private directory validation failed for '${spec.target}' (${err && err.message ? err.message : 'ACL check failed'})`,
        controlDir: dirs.controlDir,
        lockDir: dirs.lockDir,
        backupRoot: dirs.backupRoot,
        checks
      };
    }
  }

  return {
    ok: true,
    controlDir: dirs.controlDir,
    lockDir: dirs.lockDir,
    backupRoot: dirs.backupRoot,
    checks
  };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  let result;
  try {
    result = preflightServiceDirectories({
      argv: opts.passthrough,
      createMissing: opts.createMissing
    });
  } catch (err) {
    result = {
      ok: false,
      errorCode: 'PREFLIGHT_CONFIG_ERROR',
      error: err && err.message ? err.message : 'Unable to resolve service configuration for preflight'
    };
  }
  if (opts.json) {
    console.log(JSON.stringify(result));
  } else if (result.ok) {
    console.log(`[PREFLIGHT_OK] controlDir=${result.controlDir} (${result.checks.controlDir.status}) | lockDir=${result.lockDir} (${result.checks.lockDir.status}) | backupRoot=${result.backupRoot} (${result.checks.backupRoot.status})`);
  } else {
    console.error(`[PREFLIGHT_FAIL] ${result.error}`);
  }
  process.exit(result.ok ? 0 : 1);
}

module.exports = { preflightServiceDirectories };
