// Strict AppContainer BLOCKED vs PASS vs FAIL classifiers for Windows acceptance.
// Known security limits require BOTH:
//   1) empirical negative security probe confirmation from the same AppContainer, AND
//   2) specific boundary error evidence in captured stdout/stderr diagnostics.
// Generic messages alone ("Process failed", bare "IOException", "Analyzing dart-fixture...")
// MUST throw so unexpected failures still FAIL the acceptance gate.

const assert = require('node:assert/strict');

const ACCESS_DENIED_RE =
  /(?:AccessDeniedException|Access is denied|存取被拒|Permission denied|ERROR_ACCESS_DENIED|win32_err=5|errno\s*=\s*5|OS error:\s*(?:'\(null\)'\s*)?\(5\)|EACCES|EPERM)/i;

const GRADLE_VFS_OR_CANON_COMPONENT_RE =
  /(?:BuildLifecycleAwareVirtualFileSystem|GradleUserHomeServices\.createVirtualFileSystem|DefaultTemporaryFileProvider|WinNTFileSystem\.getNameMax0|WindowsLinkSupport\.getRealPath)/;

const DART_DOS_CANON_PLATFORM_RE = /_Platform\.resolvedExecutable/;
const DART_DOS_CANON_DETAIL_RE =
  /(?:dart:io\/platform_impl\.dart|type 'Null' is not a subtype of type 'String'|OS error.*5)/is;

const DART_NAMED_PIPE_COMPONENT_RE =
  /(?:CreateNamedPipe failed|ProcessException:.*(?:analysis_server|CreateNamedPipe)|Failed to start.*analysis_server)/is;
const DART_NAMED_PIPE_ACCESS_RE =
  /(?:CreateNamedPipe failed\s+5|Access is denied|存取被拒|ERROR_ACCESS_DENIED|error\s*(?:code)?[:=\s]+5|EACCES|EPERM)/i;

const FLUTTER_SNAPSHOT_CANON_RE =
  /Failed to canonicalize path.*flutter_tools\.snapshot.*(?:OS error:\s*(?:'\(null\)'\s*)?\(5\)|Access is denied|存取被拒)/i;
const FLUTTER_PIPE_OR_CACHE_COMPONENT_RE =
  /(?:CreateNamedPipe failed|ProcessException:.*(?:\bgit\b|CreateNamedPipe)|FileSystemException:.*(?:version|stamp|flutter_tools|cache))/is;

function assertCleanProcessFailure(errorCode, label) {
  assert.equal(
    errorCode,
    'LOCAL_PROCESS_FAILED',
    `${label}: unexpected non-process failure code '${errorCode || 'unknown'}' (must not classify as BLOCKED)`
  );
}

function classifyGradleOutcome({ status, errorCode, diagnostics, appContainerDosPathAvailable, probes }) {
  if (status === 'succeeded') {
    return { status: 'PASS' };
  }
  assert.equal(status, 'failed', `Unexpected Gradle task status: ${status}`);
  assertCleanProcessFailure(errorCode, 'Gradle');

  assert.equal(probes?.driveRootListDenied, true, 'Gradle BLOCKED requires same-env DRIVE_ROOT_LIST_DENIED probe');
  assert.equal(probes?.jdkWriteDenied, true, 'Gradle BLOCKED requires same-env JDK_WRITE_DENIED probe');
  assert.equal(probes?.gradleSdkWriteDenied, true, 'Gradle BLOCKED requires same-env GRADLE_SDK_WRITE_DENIED probe');
  if (!appContainerDosPathAvailable) {
    assert.ok(
      ['EPERM', 'EACCES'].includes(probes?.dosCanonicalizationError),
      `Gradle !DOS BLOCKED requires EPERM/EACCES DOS canonicalization probe, got: ${probes?.dosCanonicalizationError}`
    );
  }

  const text = String(diagnostics || '');
  assert.match(
    text,
    GRADLE_VFS_OR_CANON_COMPONENT_RE,
    'Gradle failure lacks specific VirtualFileSystem/TempFile/WindowsLinkSupport boundary diagnostic'
  );
  assert.match(
    text,
    ACCESS_DENIED_RE,
    'Gradle failure lacks specific access-denied evidence (bare IOException / Process failed must FAIL)'
  );

  return {
    status: 'BLOCKED',
    reason: appContainerDosPathAvailable
      ? 'GRADLE_APPCONTAINER_VOLUME_INFO_ACCESS_DENIED'
      : 'P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED',
  };
}

function classifyDartPubOutcome({ status, errorCode, diagnostics, appContainerDosPathAvailable, probes }) {
  if (status === 'succeeded') {
    return { status: 'PASS' };
  }
  assert.equal(status, 'failed', `Unexpected Dart pub status: ${status}`);
  assertCleanProcessFailure(errorCode, 'Dart pub');
  assert.equal(
    appContainerDosPathAvailable,
    false,
    'Dart pub failure under DOS-path-available AppContainer is unexpected and must FAIL'
  );
  assert.ok(
    ['EPERM', 'EACCES'].includes(probes?.dosCanonicalizationError),
    `Dart pub BLOCKED requires EPERM/EACCES DOS canonicalization probe, got: ${probes?.dosCanonicalizationError}`
  );
  assert.equal(probes?.dartSdkWriteDenied, true, 'Dart pub BLOCKED requires same-env DART_SDK_WRITE_DENIED probe');

  const text = String(diagnostics || '');
  assert.match(
    text,
    DART_DOS_CANON_PLATFORM_RE,
    'Dart pub failure lacks _Platform.resolvedExecutable canonicalization crash evidence'
  );
  assert.match(
    text,
    DART_DOS_CANON_DETAIL_RE,
    'Dart pub failure lacks platform_impl.dart / Null subtype / OS error 5 detail'
  );

  return {
    status: 'BLOCKED',
    reason: 'P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED',
  };
}

function classifyDartAnalyzeOutcome({ status, errorCode, diagnostics, probes }) {
  if (status === 'succeeded') {
    return { status: 'PASS' };
  }
  assert.equal(status, 'failed', `Unexpected Dart analyze status: ${status}`);
  assertCleanProcessFailure(errorCode, 'Dart analyze');

  assert.equal(probes?.localPipeAllowed, true, 'Dart analyze BLOCKED requires same-env LOCAL named pipe PASS probe');
  assert.equal(probes?.globalPipeDenied, true, 'Dart analyze BLOCKED requires same-env global named pipe DENY probe');
  assert.ok(
    ['EACCES', 'EPERM', 'EADDRINUSE'].includes(probes?.globalPipeError),
    `Dart analyze BLOCKED requires global pipe denial (EACCES/EPERM/EADDRINUSE), got: ${probes?.globalPipeError}`
  );
  assert.equal(probes?.dartSdkWriteDenied, true, 'Dart analyze BLOCKED requires same-env DART_SDK_WRITE_DENIED probe');

  const text = String(diagnostics || '');
  assert.match(
    text,
    DART_NAMED_PIPE_COMPONENT_RE,
    'Dart analyze failure lacks specific CreateNamedPipe/analysis_server ProcessException evidence (bare Analyzing dart-fixture must FAIL)'
  );
  assert.match(
    text,
    DART_NAMED_PIPE_ACCESS_RE,
    'Dart analyze failure lacks Win32 error 5 / access-denied evidence'
  );

  return {
    status: 'BLOCKED',
    reason: 'DART_ANALYZE_GLOBAL_NAMED_PIPE_DENIED',
  };
}

function classifyFlutterDiagnosticOutcome({
  status,
  errorCode,
  thrownMessage,
  diagnostics,
  appContainerDosPathAvailable,
  probes,
}) {
  if (status === 'succeeded') {
    return { status: 'PASS' };
  }
  assert.equal(status, 'failed', `Unexpected Flutter diagnostic status: ${status}`);
  assertCleanProcessFailure(errorCode, 'Flutter diagnostic');
  assert.equal(
    probes?.flutterSdkWriteDenied,
    true,
    'Flutter BLOCKED requires same-env FLUTTER_SDK_WRITE_DENIED probe'
  );

  const text = String(diagnostics || '');
  if (!appContainerDosPathAvailable) {
    assert.ok(
      ['EPERM', 'EACCES'].includes(probes?.dosCanonicalizationError),
      `Flutter !DOS BLOCKED requires EPERM/EACCES DOS canonicalization probe, got: ${probes?.dosCanonicalizationError}`
    );
    const matchedSnapshotCanon = FLUTTER_SNAPSHOT_CANON_RE.test(text);
    const matchedDartPlatform = DART_DOS_CANON_PLATFORM_RE.test(text) && DART_DOS_CANON_DETAIL_RE.test(text);
    assert.ok(
      matchedSnapshotCanon || matchedDartPlatform,
      `Flutter !DOS failure lacks snapshot canonicalization OS error 5 evidence (message=${thrownMessage || 'none'})`
    );
    return {
      status: 'BLOCKED',
      reason: 'P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED',
    };
  }

  assert.equal(probes?.localPipeAllowed, true, 'Flutter BLOCKED requires same-env LOCAL named pipe PASS probe');
  assert.equal(probes?.globalPipeDenied, true, 'Flutter BLOCKED requires same-env global named pipe DENY probe');
  assert.ok(
    ['EACCES', 'EPERM', 'EADDRINUSE'].includes(probes?.globalPipeError),
    `Flutter BLOCKED requires global pipe denial (EACCES/EPERM/EADDRINUSE), got: ${probes?.globalPipeError}`
  );
  assert.match(
    text,
    FLUTTER_PIPE_OR_CACHE_COMPONENT_RE,
    'Flutter failure lacks CreateNamedPipe/ProcessException(git)/FileSystemException(cache/version) evidence'
  );
  assert.match(
    text,
    ACCESS_DENIED_RE,
    'Flutter failure lacks access-denied / Win32 error 5 evidence (bare Process failed must FAIL)'
  );

  return {
    status: 'BLOCKED',
    reason: 'FLUTTER_APPCONTAINER_NAMED_PIPE_AND_CACHE_WRITE_DENIED',
  };
}

module.exports = {
  classifyGradleOutcome,
  classifyDartPubOutcome,
  classifyDartAnalyzeOutcome,
  classifyFlutterDiagnosticOutcome,
};
