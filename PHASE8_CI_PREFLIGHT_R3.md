# Phase 8 — consolidated CI repair candidate (not a release approval)

Base: `40d77cecf33f32bc62c72571660e30683403757a`. PR #28 remains frozen at the base pending full preflight. No CI triggered by this candidate branch; no production changes.

## Reproduced from run 48508300690 / 48508300704 logs
- Linux vNext and both Windows Issue29/31 regression gates passed; Dart checksum parsing passed. Root seven jobs passed; macOS Node22/24 cancelled and logs return BlobNotFound (cause unknown).
- Both Windows staged integration jobs: Git network capability negotiation returned empty caps; large artifact async spool returned LARGE_FILE_DENIED, including the controlled binding test. Hosted temp paths contain RUNNER~1. ProjectRegistry uses realpathSync.native; fixtures mixed JS realpath with native async realpath. Canonicalize newly created trusted fixture directories; preserve all production path/ACL/nlink/SHA checks. This is a candidate fix, not a confirmed Windows result.
- ARM64 hosted owner lacks ANDROID_HOME; no build SDK prepared. Must provision fixed verified build-tools 36.0.0 and platform 36 in a disposable trusted root, or explicitly prove and report unsupported architecture (not fake PASS). Do not introduce an unverified archive or relax SDK checks.
- x64 hosted AppContainer: Gradle exit 1, Dart analyze exit 1, Flutter snapshot exit 1. Native DOS probe nativeRealpath=ok, jsRealpath=EPERM. Five intentionally invalid staged-plan rejection probes also logged FAIL at wrapper level; not automatically the root cause of Gradle. Existing x64 fixture-only DOS lease is not production authority. Native failure cause remains unresolved; add bounded diagnostic capture for Dart/Flutter, no conversion of unknown failures to BLOCKED. Android hosted SDK root failed exact canonical check; investigate junction/alias and stage verified regular files under a trusted direct root. Do not bypass path checks.
- No Windows runtime test was executed by ChatGPT in this turn. Antigravity bridge returned HTTP 429. Native preflight still required on x64 and ARM64 using Node22 and existing Node24 baselines, with isolated toolchains. Do not push PR branch before all executable preflight items have evidence.

## Gate before single CI
1. Both architectures: Git Network 9/9; large artifact 12/12; verify no alias/symlink/hardlink acceptance, and no production scope changes.
2. Hosted-style native boundary fixture: all eligible tests pass; independently proven unavailable native capabilities explicitly BLOCKED, never mark unknown error as PASS.
3. SDK provenance and exact architecture, including Android x86/x64 nonnative limit.
4. Root, vnext full regression, tracked dist, Issue29/31; preserve production CLI hostExecutionBlocked:true.
5. macOS cancelled jobs must execute successfully, not count cancellations as passes.
