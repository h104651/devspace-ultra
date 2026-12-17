const assert = require('node:assert/strict');
const {
  classifyGradleOutcome,
  classifyDartPubOutcome,
  classifyDartAnalyzeOutcome,
  classifyFlutterDiagnosticOutcome,
} = require('./windows-blocked-classification.cjs');

const dosBlockedProbes = {
  driveRootListDenied: true,
  jdkWriteDenied: true,
  gradleSdkWriteDenied: true,
  dartSdkWriteDenied: true,
  flutterSdkWriteDenied: true,
  dosCanonicalizationError: 'EPERM',
  localPipeAllowed: true,
  globalPipeDenied: true,
  globalPipeError: 'EACCES',
};

const dosLeasedProbes = {
  ...dosBlockedProbes,
  dosCanonicalizationError: 'ok',
};

// 1. Success paths always classify PASS.
assert.equal(classifyGradleOutcome({ status: 'succeeded' }).status, 'PASS');
assert.equal(classifyDartPubOutcome({ status: 'succeeded' }).status, 'PASS');
assert.equal(classifyDartAnalyzeOutcome({ status: 'succeeded' }).status, 'PASS');
assert.equal(classifyFlutterDiagnosticOutcome({ status: 'succeeded' }).status, 'PASS');

// 2. Real Gradle diagnostics (localized zh-TW & English) -> BLOCKED.
assert.deepEqual(
  classifyGradleOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics:
      '[STDERR] > Could not create service of type BuildLifecycleAwareVirtualFileSystem using GradleUserHomeServices.createVirtualFileSystem().\n[STDERR] java.io.IOException: 存取被拒。',
    appContainerDosPathAvailable: false,
    probes: dosBlockedProbes,
  }),
  { status: 'BLOCKED', reason: 'P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED' }
);

assert.deepEqual(
  classifyGradleOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics:
      '[STDERR] > Could not create service of type BuildLifecycleAwareVirtualFileSystem using GradleUserHomeServices.createVirtualFileSystem().\n[STDERR] > java.io.IOException: Access is denied',
    appContainerDosPathAvailable: true,
    probes: dosLeasedProbes,
  }),
  { status: 'BLOCKED', reason: 'GRADLE_APPCONTAINER_VOLUME_INFO_ACCESS_DENIED' }
);

// 3. Generic Gradle messages MUST FAIL, never BLOCKED.
for (const badDiag of [
  'Process failed with exit code 1:',
  'FAILURE: Build failed with an exception.\n* What went wrong:\nGradle could not start your build.',
  'java.io.IOException: No space left on device',
  '> Could not create service of type BuildLifecycleAwareVirtualFileSystem\n> java.io.IOException: Disk full',
]) {
  assert.throws(() =>
    classifyGradleOutcome({
      status: 'failed',
      errorCode: 'LOCAL_PROCESS_FAILED',
      diagnostics: badDiag,
      appContainerDosPathAvailable: true,
      probes: dosLeasedProbes,
    })
  );
}

// 4. Uncertain / timeout / missing probe MUST FAIL for Gradle.
assert.throws(() =>
  classifyGradleOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_TREE_UNCERTAIN',
    diagnostics: 'BuildLifecycleAwareVirtualFileSystem Access is denied',
    appContainerDosPathAvailable: true,
    probes: dosLeasedProbes,
  })
);
assert.throws(() =>
  classifyGradleOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics: 'BuildLifecycleAwareVirtualFileSystem Access is denied',
    appContainerDosPathAvailable: true,
    probes: { ...dosLeasedProbes, driveRootListDenied: false },
  })
);

// 5. Real Dart pub & Dart analyze diagnostics -> BLOCKED; generic messages -> FAIL.
assert.deepEqual(
  classifyDartPubOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics:
      "[STDERR] Exception: 'type 'Null' is not a subtype of type 'String''\n#0      _Platform.resolvedExecutable (dart:io/platform_impl.dart:39)",
    appContainerDosPathAvailable: false,
    probes: dosBlockedProbes,
  }),
  { status: 'BLOCKED', reason: 'P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED' }
);

assert.throws(() =>
  classifyDartPubOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics: 'Process failed with exit code 255:',
    appContainerDosPathAvailable: false,
    probes: dosBlockedProbes,
  })
);

assert.deepEqual(
  classifyDartAnalyzeOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics:
      'Analyzing dart-fixture...\n[STDERR] Unhandled exception:\n[STDERR] ProcessException: CreateNamedPipe failed 5 (Access is denied.)\n[STDERR]   Command: C:\\...\\dart.exe ...\\analysis_server.dart.snapshot',
    probes: dosLeasedProbes,
  }),
  { status: 'BLOCKED', reason: 'DART_ANALYZE_GLOBAL_NAMED_PIPE_DENIED' }
);

assert.deepEqual(
  classifyDartAnalyzeOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics:
      'Analyzing dart-fixture...\n[STDERR] Unhandled exception:\n[STDERR] ProcessException: CreateNamedPipe failed 5 (Access is denied.)\n[STDERR]   Command: C:\\...\\dart.exe ...\\analysis_server.dart.snapshot',
    probes: { ...dosLeasedProbes, globalPipeError: 'EADDRINUSE' },
  }),
  { status: 'BLOCKED', reason: 'DART_ANALYZE_GLOBAL_NAMED_PIPE_DENIED' }
);

for (const badDartAnalyze of [
  'Analyzing dart-fixture...\nProcess failed with exit code 1: Analyzing dart-fixture...',
  'Analyzing dart-fixture...\n  error - Undefined name \'x\' - lib\\fixture.dart:1:1',
  'Process failed with exit code 1',
]) {
  assert.throws(() =>
    classifyDartAnalyzeOutcome({
      status: 'failed',
      errorCode: 'LOCAL_PROCESS_FAILED',
      diagnostics: badDartAnalyze,
      probes: dosLeasedProbes,
    })
  );
}

assert.throws(() =>
  classifyDartAnalyzeOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics: 'ProcessException: CreateNamedPipe failed 5 (Access is denied.)',
    probes: { ...dosLeasedProbes, globalPipeDenied: false },
  })
);

// 6. Real Flutter diagnostics -> BLOCKED; generic messages -> FAIL.
assert.deepEqual(
  classifyFlutterDiagnosticOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics:
      "[STDERR] Failed to canonicalize path '<FIXTURE_ROOT>\\offline-context\\sdk\\flutter\\bin\\cache\\flutter_tools.snapshot'. OS error: '(null)' (5).",
    appContainerDosPathAvailable: false,
    probes: dosBlockedProbes,
  }),
  { status: 'BLOCKED', reason: 'P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED' }
);

assert.deepEqual(
  classifyFlutterDiagnosticOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics:
      "[STDERR] ProcessException: CreateNamedPipe failed 5 (Access is denied.)\n[STDERR]   Command: git.exe log -n 1",
    appContainerDosPathAvailable: true,
    probes: dosLeasedProbes,
  }),
  { status: 'BLOCKED', reason: 'FLUTTER_APPCONTAINER_NAMED_PIPE_AND_CACHE_WRITE_DENIED' }
);

assert.deepEqual(
  classifyFlutterDiagnosticOutcome({
    status: 'failed',
    errorCode: 'LOCAL_PROCESS_FAILED',
    diagnostics:
      "[STDERR] FileSystemException: Cannot open file, path = '...\\sdk\\flutter\\version' (OS Error: Access is denied, errno = 5)",
    appContainerDosPathAvailable: true,
    probes: dosLeasedProbes,
  }),
  { status: 'BLOCKED', reason: 'FLUTTER_APPCONTAINER_NAMED_PIPE_AND_CACHE_WRITE_DENIED' }
);

for (const badFlutter of [
  'Process failed with exit code 1:',
  'FLUTTER_PREPARED_RESULT_UNCERTAIN',
  'Error: Unable to find git in your PATH.',
  'Unhandled exception: FormatException: Unexpected character',
]) {
  assert.throws(() =>
    classifyFlutterDiagnosticOutcome({
      status: 'failed',
      errorCode: 'LOCAL_PROCESS_FAILED',
      thrownMessage: badFlutter,
      diagnostics: badFlutter,
      appContainerDosPathAvailable: true,
      probes: dosLeasedProbes,
    })
  );
  assert.throws(() =>
    classifyFlutterDiagnosticOutcome({
      status: 'failed',
      errorCode: 'LOCAL_PROCESS_FAILED',
      thrownMessage: badFlutter,
      diagnostics: badFlutter,
      appContainerDosPathAvailable: false,
      probes: dosBlockedProbes,
    })
  );
}

console.log('WINDOWS_BLOCKED_CLASSIFICATION PASS');
