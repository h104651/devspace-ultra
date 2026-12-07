# Issue #31 / PR #28 synchronization — 2026-12-07

## Exact integration parents

- PR28 original head: `ee0f321df4780143f53c5875088c5460ab09ab5c`
- Main (includes final production evidence): `69478da115b81d13d0deecbbba39eacf48bdcbe5`
- Shared ancestor: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- Two-parent integration candidate: `60e90d07839aba8b0952624d0daff608e170d0f2`

Main runtime release 139c5b90b319e9a3e048fd2c83e7b217375717e9 remains deployed; no production runtime, settings, ACLs, permissions or Gateway changes.

## Merge method and conflict decisions

All 18 overlapping files were reconstructed from the common-ancestor unified patches, verifying both reconstructed Git blob SHA-1 values against the exact parent blobs before merging. All 50 main-only paths were included by exact Git tree blob references. PR28-only paths preserved. The eight overlapping core source/generated pairs were reconciled explicitly, not by wholesale ours/theirs. Main's per-device registration serialization, durable recovery reservation/session authority transaction, strict ACK and poll fencing remain the baseline; PR28's fixed-profile policy revision, exact scopes, cancellation, artifact transfer and Git-write negotiation retained. Node ConnectionManager takes optional recovery store followed by the PR28 transfer/policy arguments; GatewayServer passes both. Agent recovery registration and commit/poll path coexist with policy revision and transfer negotiation. Pending recovery also rejects staged assignments, attempt operations, artifact authorization and Git completion. CI deployment needs all five native/Linux verification job IDs; deploy remains explicit workflow_dispatch main-only with inventory gate.

Tracked dist synchronized from exact parent patches and explicit mirrored changes. **Compiler equivalence and regression CI are not yet verified**; this is a draft development candidate, not a deployable release. Added regression for staged assignment during pending recovery and five-job deployment gate.

## Phase 4 native npm diagnostic

Pre-sync native x64/ARM64 CI failed at actual MCP `npm_test` with `LOCAL_PROCESS_FAILED` and empty captured stdout. Earlier direct probe's expected invalid-plan negatives are separate. Existing stderr capture only instrumented the direct probe executor, not the Agent-created executor. Added bounded fixture-only process diagnostics on the actual Agent executor for synthetic node/npm profiles (4 KiB maximum, fixture path substitution, restoration in finally). No policy relaxation, fake npm wrapper, network access, new credentials, or change to production process output behavior. npm failure root cause remains pending actual native diagnostics. Do not mark Phase 4 pass until real npm test/build artifact bytes, single attempt, fence and terminal ACK cleanup are green on both native architectures. Then continue original Python, Flutter/Dart/Android and Phase 5–7 plans. No new broad redesign.

## Deployment hold

PR28 remains Draft. `hostExecutionBlocked: true` remains on production CLI. Do not merge PR28 to main or deploy from this branch. Issue #31 is closed for its independently accepted scope; no repeat production reboot required.

## First merged-candidate CI and package repair

Run [47782367291](https://github.com/h104651/devspace-ultra/actions/runs/47782367291), head `4476d295d55fad8a4eb5359eff9aca2c77ee3f97`: Linux 751/0, full tracked dist equivalence, Wrangler dry-run and Windows Identity passed. Native x64 job 146504180217 and ARM64 job 146504180245 failed at Install, before the Phase 4 fixture, with npm EUSAGE / Missing devspace-ultra@0.3.0 from lock file. Issue31 commit 7cf7defa849463eb91a9797c4d310841dd43df80 introduced `"devspace-ultra": "file:.."` plus the helper scripts. The combined 171-file ancestor diff showed no added import/require of that package; the pre-Issue31 vNext manifest had no such dependency. Treat it as an incidental local self-package link, not a recovery requirement. Remove only that dependency; retain both native helper scripts. Align package-lock root and top-level version from 2.0.1 to existing package version 2.1.0; all 105 resolved non-root entries preserved byte-for-byte in parsed content. Verified exact dependencies/devDependencies/engines agreement; added regression for manifest-lock identity and no self dependency. Keep strict npm ci gate rather than substituting npm install. Actual native install and prior npm_test root cause still require CI. Native service verification jobs had passed Issue29 and were still running Issue31 tests at inspection; no outcome inferred. No production changes.

## Native failure repair batch

Run 47783357825: Linux 756/0, dist parity and dry-run passed; both native runner installs now pass. Jobs 146507423838/146507424375 captured identical real npm_test errors: Node 24.22.3 loader realpathSync -> lstat C:\\ -> EPERM, after NATIVE_RUNNER_OFFLINE_TOKEN_VERIFIED, child exit 1. The official npm.cmd invokes Node entrypoints without the loader compatibility already used by direct native Node probes. Candidate: fixed NODE_OPTIONS (--preserve-symlinks --preserve-symlinks-main) only for the three exact staged npm wrapper vectors under protected tools/sdk. Reject other staged npm vectors. No ambient environment, drive-root ACL, identity or network expansion. Unrelated staged Node probe asserts NODE_OPTIONS absent. Native verification still required; npm internals may expose additional compatibility constraints.

Previous merged-run native Issue31 service jobs 146504180288/146504180432 reported 23/1: Test5B attempted local:build_project using production CLI, correctly denied by PR28 hostExecutionBlocked and execution-policy admission. Replace that stale test setup with an actual authorized local:write_file mutation through real gateway and worker, fixture-only preload delaying return after the file has been written. The preload is injected by the disposable daemon test subprocess for the exact worker entry, never a production CLI flag. Require running task and exact written bytes before the actual native WM_ENDSESSION, then retain the existing lock and STOPPED_UNCLEAN assertions. Assert build capability remains absent. Do not weaken admission or bypass the real worker shutdown path. Redact diagnostic JSON keys that may contain fixture secrets. No source runtime changes outside the native runner; no tracked dist changes required. Both repairs submitted as one batch, pending native CI.

## Exact quoted npm vector correction

Run [47784515137](https://github.com/h104651/devspace-ultra/actions/runs/47784515137) at `cf0e254c8d29f7717e02394b41832c10585c71b1`: Linux 756/0, compiled runtime parity, Wrangler dry-run and Windows Identity passed. Native runner x64 146511280983 and ARM64 146511281588 failed earlier than the loader: LOCAL_RUNNER_REJECTED / InvalidDataException at npm_test, with no native child execution marker. Reconstructed the exact TypeScript command construction: outer double quotes enclose the individually quoted wrapper and arguments. The prior native tail comparison retained the final outer quote and therefore could never match a valid profile. Strip precisely that one character after full ParsePlan regex validation; preserve all three exact allowlisted vectors, no new commands or ACL grants. Added three negative native checks (unapproved script, extra flag, install) against the staged genuine npm.cmd. Actual npm execution and the changed shutdown fixture remain pending CI; do not infer success from the local string reconstruction. No production changes.
