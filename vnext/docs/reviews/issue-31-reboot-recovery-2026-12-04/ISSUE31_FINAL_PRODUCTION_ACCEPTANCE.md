# Issue #31 — Final production acceptance (2026-12-07)

**Verdict:** PASS for the agreed scoped rollout. PR #32 merged; production Gateway and both Windows ARM64 agents upgraded. No additional development or physical restart required for this release acceptance.

## Immutable deployment baseline

- Runtime release (both hosts): `139c5b90b319e9a3e048fd2c83e7b217375717e9`.
- Gateway version: `5818b4d4-0df6-420a-83e7-7013b8137eb3` (100% traffic); deployment `9c339f58-25db-4265-b6c2-5616be2169bd`, 07:46:42.744 UTC.
- Previous Gateway rollback version: `20a944b9-9492-42a8-8f72-5eb758bddcf0`; host rollback release `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf` preserved, conditional on safe shutdown and ownership reconciliation. Do not restore stale locks or clear budgets.
- [PR #32](https://github.com/h104651/devspace-ultra/pull/32); [main CI](https://github.com/h104651/devspace-ultra/actions/runs/47771424627); [production workflow](https://github.com/h104651/devspace-ultra/actions/runs/47773230357).
- [Physical canary evidence](ISSUE31_PHASE3_PHYSICAL_REBOOT_EVIDENCE.md): 8/8 normal restart and 10/10 cross-boot residual recovery, isolated persistent Node Gateway. First restart drained worker but OS terminated daemon before final cleanup; Layer 2 recovered residual controls. No new production physical reboot or deployed Cloudflare cross-boot canary is claimed.

## Host deployment evidence (original blobs retained)

- WS1: [migration and D07 report](../../../../evidence/ws1-migration/ISSUE31_WS1_PRODUCTION_MIGRATION_2026-12-07.md), evidence commit `43fdedb2a6e44b03cfdf09ef23d0193f2dcb6c8c`. Legacy records archived under private ACL, native helper verified, scheduled task only action paths changed, clean IPC stop/start and post-restart remote tasks accepted.
- WS2: [initial failed upgrade and rollback](ISSUE31_PHASE4_WS2_PRODUCTION_DEPLOYMENT_EVIDENCE.md), [scoped ACL remediation and retry](ISSUE31_PHASE4_WS2_ACL_REMEDIATION_EVIDENCE.md), evidence commit `8d6a144c6989cb487b01535aa156e9220553ed6b`. Inherited CodexSandboxUsers RX correctly refused; empty old lock directory archived, official protected lock directory recreated, parent/control ACL and config digests unchanged. R01–R07 PASS. Three projects retain read-only configuration. Remote project status independently confirms read=true, write/test/build/hostExecution=false for smoke project.
- Both hosts: single connection each at independent device query (WS1 last heartbeat 08:22:24.011 UTC, WS2 08:22:26.069 UTC). Host release identity and local native/ACL evidence are from committed reports, not a new independent local execution.

## Independent authenticated production MCP after clean stop/start

| Device | Capability | Task ID | Attempt | Result |
|---|---|---|---|---|
| WS1 | local:project_status | task-2f61f2811bc59cca | attempt-1-8f70a712 | succeeded |
| WS1 | local:read_file | task-e4f6b263b2dd4b62 | attempt-1-7539c9f7 | succeeded |
| WS2 | local:project_status | task-a2d8a3f61ca9c8c3 | attempt-1-c590417c | succeeded |
| WS2 | local:read_file | task-fb3e165c1edba59f | attempt-1-b61a9edb | succeeded |
| WS2 | local:git_status | task-ab29aaeb7486538e | attempt-1-8c47bb15 | succeeded |

Read-only Cloudflare DO query independently verified all five tasks target/claimedBy exact device, one successful attempt each, zero queued/claimed/acknowledged/running/retrying/stale tasks. Historical cancelled write task had no start, no active attempt and empty attempts. All inventory queries wrote zero rows.

Read SHA-256 matches host evidence: WS1 README `49ddaf6805a1796af0d0bd63e6a7971dc556b106e3a3a454fd0c228fa6bb1115`; WS2 fixture `9421b4b6c9ce255c279892ded5eb6adabcfa19745b5b761fb54e189f9f268fc4`.

## Limits and handoff

- Verified full Windows Restart (BootType 0) only; Fast Startup/Hibernate remain explicitly unqualified and fail closed. WS2 Fast Startup enabled; no power-policy changes authorized or made. Actual unattended startup after new production host reboot not repeated.
- No forced termination or mutation test in production; prior CI and canary supply those scoped safety tests. No claim of seven-day soak.
- Docs/evidence integration only; runtime SHA and Gateway remain unchanged. No redeploy needed.
- PR #28 remains draft, previously frozen at ee0f321df4780143f53c5875088c5460ab09ab5c. Resume development by integrating current main in that branch, preserving Issue #29/#31 security invariants, resolving conflicts deliberately, then repairing staged npm fixture failure and completing previously agreed phases. Do not merge PR #28 into main or activate host execution as part of this acceptance.
