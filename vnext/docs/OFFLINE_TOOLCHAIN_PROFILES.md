# Offline toolchain profile planner (DRAFT)

This local planner generates the existing project `commands.test/build` structure. It does not execute a tool, scan a machine, discover credentials, edit projects.json, grant a Windows SID, modify ACLs, grant an OAuth scope or authorize activation.

Run locally from vnext with an already-installed ts-node: `npx --no-install ts-node scripts/plan-offline-runners.ts <local-plan.json>`. The input must explicitly select profiles, staged absolute Windows paths, and an optional normalized project-relative working directory. Example:

```json
{
  "tools": {
    "flutter": "C:\\StagedTools\\flutter\\bin\\flutter.bat",
    "dart": "C:\\StagedTools\\flutter\\bin\\dart.bat"
  },
  "profiles": ["flutter_analyze", "flutter_test", "flutter_build_apk_debug"],
  "workingRelativePath": "app/mobile"
}
```

| Category | Fixed candidate IDs |
|---|---|
| Flutter | flutter_analyze, flutter_test, flutter_build_apk_debug, flutter_pub_get_offline |
| Dart | dart_analyze, dart_test, dart_format_check |
| Android | gradle_test, gradle_assemble_debug, java_version, adb_version |
| Node.js | node_version, npm_test, npm_build, npm_ci_offline |
| Python | python_version, python_pytest |

Dependency-changing profiles require explicit `allowDependencyMutation: true` in local planner input. This is a planning gate, not runtime authorization. Existing Build/Test scopes, per-project permissions, local runner policy and production runtime hold still apply. npm explicit test/build scripts execute project code even with --ignore-scripts (which suppresses lifecycle hooks for these commands); dependencies may still execute code. Gradle plugins, Python tests and Flutter projects also execute code. Network and protected file access must be constrained by the OS identity rather than by command names.

The current AppContainer candidate uses a deliberately minimal environment, no inherited profile or caches, and does not yet provide a staged multi-tool PATH or isolated SDK/cache configuration. These profiles are not claimed runnable on either workstation. Their tool paths must be independently verified and protected from workspace replacement; offline dependency caches, wrapper distributions, Android SDK licenses and actual native toolchain architecture/compatibility need proof. In particular Gradle wrapper and Flutter may require staged auxiliary executables and writable caches. Do not grant access to drive roots, host profile or signing credentials to fix compatibility.

Not enabled: release APK/AAB signing, publication, dependency network downloads, Python installation, ADB device install/shell, Git network/mutation or arbitrary commands. These need distinct explicit policies and tests. Git read/diff/log should use its own bounded read capability rather than pretending to be Build/Test. No production CLI flag is introduced.

## Git committed-history profiles (interim)
The planner now supports `git_log` and `git_diff_commits`, with explicit per-profile `gitSelections` containing full object IDs and a bounded log count. These fixed queries use a direct staged `.git` directory, committed objects only, no external diff/textconv/signature/notes/replace refs, and no protocol access. The native offline environment disables global/system Git config, lazy fetch, optional locks and terminal prompts. The reserved test runner IDs require the configured Windows AppContainer path. No remote argument, branch expression, working-tree diff, Git mutation or credential handling. Real disposable Git repository tests verify the generated vectors and dirty-worktree preservation. This interim path uses the existing test execution scope and locally approved profiles, not the final independent Git read MCP API. Repository-local config/object alternates and staged toolchain integrity still require isolation/provisioning review; the command switches are not a standalone sandbox. Native Git staging compatibility remains unverified. Do not enable production execution on this basis.

The planner and reserved runtime IDs now share canonical argument construction. Runtime rejects modified vectors, non-git.exe profiles, environment overrides and timeouts exceeding 30 seconds. Object IDs must match the repository object format (40 for SHA-1, 64 for SHA-256); the planner validates syntax, not object existence or repository format. Local staged repository and executable identity still need verification before activation.

### Dynamic committed-history execution candidate
Added a separate executor case with a shared strict payload validator. The operation and immutable object IDs can vary, but executable, working directory, timeout, environment and locally authorized profile cannot. Reuses the offline Git guard; still requires the explicit configured test profile and project read/test/hostExecution permissions (no caller test scope required for the forthcoming separate route). This commit does not advertise or route the capability. Production hold unchanged. CI pending.

### Phase 4 — Android version diagnostics candidate
`java_version` uses the JDK 9+ stdout `--version` command. `java-version.txt` and `adb-version.txt` are fixed, bounded diagnostic artifacts, normalized to version numbers; installation paths, host OS and JVM vendor/runtime details are omitted. Node/Python output contracts remain unchanged. The same staged fence and fresh artifact checks apply. This is not proof of native JDK/ADB staging, Flutter/Dart execution, Gradle or APK/AAB builds. Native Windows x64/ARM64 tests remain required. The current artifact ceiling (16 MiB per file, 32 MiB batch at staged collection) must not be silently increased or bypassed to transport large APKs; design and validate bounded transfer separately. No production activation.

The hosted Java fixture provisions the exact Microsoft JDK 21.0.11 on x64 and ARM64, checks PE architecture of `java.exe`, `java.dll` and `jvm.dll`, copies only its bounded runtime layout into the existing protected SDK directory, and verifies relocation before submitting the fixed version profile via MCP/Gateway/Agent/AppContainer. An independent package probe must be denied writing inside the staged JDK. This fixture is a candidate until both hosted runs pass; it does not prove Gradle compilation or production device readiness. ADB native staging remains open.

### Phase 4 — pinned Gradle Wrapper and Java compilation fixture (candidate)
Gradle 9.2 introduced native Windows ARM64 support (https://docs.gradle.org/9.2.0/release-notes.html). The disposable hosted fixture pins 9.9.3, the upstream wrapper commit `0dd6ee0b627383856db81ba6635c3fc6718160ce`, and the official distribution/JAR SHA-256 values (https://gradle.org/release-checksums/). Only the trusted hosted preparation downloads; the package uses a local file URL with a protected ZIP and a private Gradle cache. The existing fixed `gradle_test` command must compile real Java and execute four checks, export a fresh receipt, and preserve the protected archive. The native staged environment supplies only the fixed System32 COMSPEC needed by the official batch script, not caller shell arguments or host environment inheritance. Gradle's single-use daemon/local IPC may be incompatible with zero-capability AppContainer even with `--no-daemon`; this fixture deliberately fails closed rather than granting loopback/network or falling back to host execution. No native pass is claimed yet. This is a Gradle/Java integration, not JUnit, AGP, Flutter or Android APK acceptance. Existing production hold unchanged. The fixture wait is bounded (180 seconds for Gradle and 600 seconds for the hosted integration); CI has not been run.

### Phase 4 — native Dart SDK candidate
Added `dart_pub_get_offline` as a dependency-mutating Build profile, requiring the same explicit local approval, with fixed arguments `pub get --offline`. Gateway allowlist and tracked compiled candidate are synchronized; compiler parity pending. Hosted preparation selects Dart 3.11.5 x64/ARM64 from the official archive and verifies the publisher checksum sidecar, archive size and PE architecture; the exact per-architecture digests have not yet been independently retrieved/pinned. The protected SDK and separate dependency-free workspace exercise real pub resolution, analyze, non-mutating format check, and protected lockfile receipt. The fixture verifies package configuration, unchanged source/lock and denied writes to SDK. This is a local staged-dispatch fixture (not yet the MCP/WebSocket end-to-end path for Dart), and no Windows run has passed yet. Dart `test` requires staged package:test dependencies and separate verification; Flutter engine/tool bootstrap, test, APK/AAB, Android SDK and AGP remain open. No fallback to x64 emulation on ARM64, no SDK ACL relaxation or production activation.

### Phase 4 — Flutter bootstrap lock compatibility boundary (candidate)
Source audit of Flutter 3.44.0 `bin/internal/shared.bat` and `packages/flutter_tools/lib/src/cache.dart` confirms that the batch launcher opens `bin/cache/flutter.bat.lock` for redirection and the Dart tool opens `bin/cache/lockfile` for writing. The archive/SDK directory cannot simply be made writable because it also contains the executable Dart VM, tool snapshot, engine artifacts and stamps. A new synthetic hosted fixture provisions exactly two separate regular low-integrity lock files with read/write rights for the disposable AppContainer SID, without delete/execute or directory-create rights. Both lock writes must succeed while delete/rename, snapshot/stamp changes and arbitrary cache file creation remain denied. It independently checks the preserved bytes after native job drain. This is only a proof candidate for an ACL mechanism, not Flutter execution; actual wrapper locks and upstream bootstrap/cache compatibility still require native proof. No production ACL or SDK changes, and no changes to the execution broker's permissions.
