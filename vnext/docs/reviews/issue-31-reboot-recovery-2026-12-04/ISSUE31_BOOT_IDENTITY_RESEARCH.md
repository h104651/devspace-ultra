# Issue #31 — Windows Boot Identity & Process Identity Research (`ISSUE31_BOOT_IDENTITY_RESEARCH.md`)

- **Repository**: `h104651/devspace-ultra`
- **Frozen Base SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Engineering Branch**: `fix/vnext-issue-31-reboot-recovery`
- **Empirical Test Host**: `Workstation-1` (`win32/arm64`, Windows 11 Pro Build `28000`, `Node v22.23.2`)

---

## 1. Requirements & Disqualified Signals

Per engineering requirements (R02) and the 2026-12-03 incident RCA:
- Must distinguish **same boot** (including Sleep/Modern Standby/Hibernate resume, NTP clock adjustments, same-boot crash, duplicate startup) from **cross-boot restart/shutdown/power-loss**.
- Must work under **non-administrator `RunLevel Limited`** (`Interactive`) accounts on both `win32/x64` and `win32/arm64`.
- **Explicitly Disqualified as Sole Signals**:
  1. PID non-existence alone (`process.kill(pid, 0)`) — vulnerable to same-boot crash and PID reuse.
  2. `Date.now()` or file `mtime` — mutable by NTP, user clock change, or backup/copy tools.
  3. `Win32_OperatingSystem.LastBootUpTime` / `NtQuerySystemInformation(SystemTimeOfDayInformation).BootTime` — `[Empirical Test]` proved on 2026-12-03 that `Kernel-General` ID `1` NTP correction (`-26553 ms`) shifted `LastBootUpTime` from `17:39:59` back to `17:39:32` (`2026-12-03T09:39:32.8079023Z`), making wall-clock boot time non-immutable!
  4. Simple uptime comparison (`GetTickCount64()` / `QueryUnbiasedInterruptTime()`) — cannot distinguish a short uptime after reboot from a similar uptime on the previous boot if the daemon started at the same relative uptime offset, and `GetTickCount64()` advances during sleep while `QueryUnbiasedInterruptTime()` freezes during sleep.

---

## 2. Candidate Boot Identity Sources Comparison

| Candidate | Mechanism / API | Non-Admin (`Limited`) Access | NTP Immune? | Sleep/Resume Stable? | Cross-Reboot Unique? | Empirical Observation (`win32/arm64`) | Verdict |
|---|---|---|---|---|---|---|---|
| **`System` Event Log Boot Anchor** (`Kernel-General` ID `12` + `EventLog` ID `6005` + `Kernel-Boot` ID `27`) | `wevtutil.exe qe System ... /f:xml` | `[Empirical Test]`: `System` SDDL grants `0x1` (Read) to `IU` (`INTERACTIVE`), `SU` (`SERVICE`), `S-1-5-3` (`BATCH`), `S-1-5-32-573` (`Event Log Readers`), `BA`, `SY`. | **Yes**: `EventRecordID` is a monotonic 64-bit counter; `StartTime` is written at boot before NTP. | **Yes**: Sleep (`S3`/`S0ix`) and Hibernate resume (`BootType=2`) do **not** emit `Kernel-General` `12` or advance `EventRecordID`. | **Yes**: Cold boot, Restart, Update Restart, and Power Loss all emit a new `Kernel-General` `12` (`EventRecordID` strictly increases) and `EventLog` `6005`. | `Kernel-General` `12`: `RecordId=202444`, `StartTime=2026-12-03T09:39:59.3555894Z`, `BootMode=0` (`111 ms`). `Kernel-Boot` `27`: `RecordId=202452`, `BootType=0` (`35 ms`). `EventLog` `6005`: `RecordId=202434`. | **RECOMMENDED PRIMARY** |
| **`HKLM\...\PrefetchParameters\BootId`** | `reg.exe query` (`REG_DWORD`) | `[Empirical Test]`: `BUILTIN\Users` has `ReadKey` Allow. | **Yes**: Integer boot counter. | **Yes**: Does not increment on Sleep/Resume. | **Usually**, `[Unverified Assumption]` if `SysMain`/Prefetcher disabled on Server/VM SKUs. | Observed `0x3b` (`59`) in `27 ms`. **Note**: Differed by 1 from `KUSER_SHARED_DATA.BootId` (`60`)! | **CORROBORATING ONLY** |
| **`KUSER_SHARED_DATA.BootId`** (`0x7FFE0000 + 0x2C4`) | Shared kernel/user read-only page (`ntddk.h`) | **Yes** (every user-mode process). | **Yes**: Incremented by `winload.efi` in `\Windows\bootstat.dat`. | **Yes** (Sleep). `[Unverified Assumption]` for Fast Startup `winresume.efi`. | **Yes** on cold/restart. | Observed `60` (`0x3C`) at `0x7FFE0000 + 0x2C4` on ARM64 Build `28000` via C# `Marshal.ReadInt32`. | **CORROBORATING ONLY** (requires native/C# code and internal struct offset `0x2C4`) |
| **`SystemBootEnvironmentInformation.BootIdentifier`** (`NtQuerySystemInformation` class `90`) | `ntdll.dll` undocumented class `90` | Yes | Yes | Yes | **NO!** `[Official Docs]` / `[Empirical Test]`: Maps to static BCD `{current}` OS loader GUID, NOT a per-boot nonce! | Observed `f6ef53dc-3eed-11f1-a2b4-a20558712b59` (`FirmwareType=2`). | **REJECTED** |
| **`SystemTimeOfDayInformation.BootTime`** (`NtQuerySystemInformation` class `3`) | `ntdll.dll` opaque struct (`48` bytes) | Yes | **NO!** Shifts with NTP `SetSystemTime`. | Yes | Shifts on NTP even within same boot. | Observed `2026-12-03T09:39:32.8079023Z` (identical to NTP-shifted `LastBootUpTime`). | **REJECTED** |
| **`Win32_OperatingSystem.LastBootUpTime`** | WMI/CIM | Yes (`BUILTIN\Users`) | **NO!** | Yes | Shifts on NTP. | Observed `2026-12-03 17:39:32 +08:00` (`-26553 ms` NTP delta from `17:39:59`). | **REJECTED** |
| **`Kernel-Power` Event ID `566`** (`BootId`) | `System` Event Log | Yes (`IU`) | Yes | Logs `BootId` on standby transitions. | **Only emitted when power/session transition occurs**; absent on idle/AC systems. | Last event on WS1 was `2026-08-27` (`BootId=45`); zero events for boot #59/60! | **REJECTED** (too sparse) |
| **Logon Session `AuthenticationId` (LUID)** | `GetTokenInformation(TokenStatistics)` | Yes | Yes | Constant across Sleep/Resume. | Changes on reboot **and** on same-boot Logoff/Logon. | Observed `0x00000000000A9A49` (`SessionId=1`). | **AUXILIARY DIAGNOSTIC ONLY** (conflates logoff with reboot) |

---

## 3. Recommended Composite Boot Identity Specification

### 3.1 Canonical Structure (`bootIdentity`)
Collected synchronously at daemon startup via native Windows built-in binaries (`wevtutil.exe` + `reg.exe`, total measured latency `~155 ms` in `issue31-boot-identity-poc.js`):

```json
{
  "schemaVersion": 1,
  "platform": "win32",
  "arch": "arm64",
  "kernelBootRecordId": 202444,
  "kernelStartTimeUtc": "2026-12-03T09:39:59.3555894Z",
  "kernelBootMode": 0,
  "kernelBootTypeRecordId": 202452,
  "kernelBootType": 0,
  "eventLogStartRecordId": 202434,
  "prefetchBootId": 59,
  "bootEpochFingerprint": "6ebc9284d85c87db3835d77b133c41039f1832f2a14d61eb8af1ac28995206ab"
}
```

- `bootEpochFingerprint = sha256(JSON.stringify({ kernelBootRecordId, kernelStartTimeUtc, kernelBootMode, eventLogStartRecordId }))`.
- **Mandatory Fields**: `kernelBootRecordId` (positive safe integer), `kernelStartTimeUtc` (valid ISO timestamp), `eventLogStartRecordId` (positive safe integer). If any mandatory field is missing or unreadable (e.g., non-interactive token without Event Log read permission, or `System` log cleared/corrupted), **Boot Identity acquisition fails closed**.
- **Optional Corroborating Fields**: `kernelBootTypeRecordId`, `kernelBootType`, `prefetchBootId` (nullable if absent on Server/VM SKUs).

### 3.2 Deterministic New-Boot Verification Rules (`verifyConfirmedNewBoot(prev, cur)`)
Recovery is permitted **ONLY** when **ALL** of the following hold:
1. Both `prev.bootIdentity` and `cur.bootIdentity` pass schema v1 validation (`schemaVersion === 1`, `platform === 'win32'`).
2. **Strict Monotonicity**:
   - `cur.kernelBootRecordId > prev.kernelBootRecordId`
   - `cur.eventLogStartRecordId > prev.eventLogStartRecordId`
   - `cur.kernelStartTimeUtc !== prev.kernelStartTimeUtc`
   - `cur.bootEpochFingerprint !== prev.bootEpochFingerprint`
3. **Corroborating Consistency (No Regression)**:
   - If both `prev.prefetchBootId` and `cur.prefetchBootId` are non-null integers: `cur.prefetchBootId >= prev.prefetchBootId` (note: do not strictly require `>` until `PrefetchParameters\BootId` behavior when `SysMain` is off is tested, or require `>` only if `SysMain` is running; regression `<` always fails closed!).
   - If `cur.kernelBootType !== null` and `cur.kernelBootTypeRecordId > prev.kernelBootRecordId`: `cur.kernelBootType` must be `0` (`Cold/Restart`) — never `2` (`Hibernate Resume`).
4. **Sleep / Hibernate / Same-Boot Protection**:
   - During Sleep (`S3`/`S0ix`) or Hibernate (`BootType=2`) resume, `kernelBootRecordId` and `eventLogStartRecordId` remain unchanged (`cur.kernelBootRecordId === prev.kernelBootRecordId`), so `verifyConfirmedNewBoot` deterministically returns `SAME_BOOT`.
5. **Event Log Clear / Tamper Protection**:
   - If an actor clears the `System` Event Log (`wevtutil cl System`), `EventRecordID` resets or `Kernel-General` `12` disappears (`cur.kernelBootRecordId <= prev.kernelBootRecordId` or missing), causing `verifyConfirmedNewBoot` to **fail closed** (`BOOT_IDENTITY_REGRESSION_OR_UNVERIFIED`).

---

## 4. OS-Authoritative Process Creation Identity (Anti-PID-Reuse)

### 4.1 Why `Date.now()` `startedAt` Is Insufficient
- `[Source Code]`: `service-common.ps1:68-69` compares `Win32_Process.CreationDate` against `Control.startedAt` (`Date.now()`) with a `±15000 ms` fuzzy tolerance. `agent-daemon.js:161` and `agent-cli.ts:238` store `Date.now()`, which is vulnerable to NTP jumps and sub-15s startup jitter.

### 4.2 Exact 64-Bit Kernel Process Creation Identity
- `[Official Docs]` & `[Empirical Test]`:
  - Windows stores `EPROCESS.CreateTime` once at process creation as a 64-bit `FILETIME` (100-ns intervals since `1601-01-01T00:00:00Z`), unaffected by subsequent NTP clock steps.
  - Empirically verified on `win32/arm64` (`Node v22.23.2`):
    - `[System.Diagnostics.Process]::GetProcessById($pid).StartTime.ToFileTimeUtc()` returned `134408435672828936`
    - P/Invoke `kernel32!GetProcessTimes` returned `134408435672828936` (**exact 100-ns match**, zero `csc.exe` compilation needed!)
    - `Win32_Process.CreationDate` truncated sub-microsecond ticks (`134408435672828930`).
- **Process Identity Tuple**:
  ```json
  {
    "pid": 53384,
    "creationFileTime": "134408436335254505",
    "parentPid": 50280,
    "executablePath": "C:\\Program Files\\nodejs\\node.exe",
    "commandLineHash": "<sha256 of normalized command line>"
  }
  ```
  *(Note: Storing `commandLineHash` instead of raw command line ensures zero accidental leak of any CLI args in lock/audit records, while verifying exact process match.)*

### 4.3 Live vs Exited vs Reused Classification
When checking a prior PID `P` recorded with `{ pid, creationFileTime, executablePath, commandLineHash }`:
1. If OS lookup (`Get-Process -Id P` + `Win32_Process`) fails with `not found` -> **`PROCESS_ABSENT`**.
2. If OS lookup returns a process `Q`:
   - If `Q.creationFileTime === prev.creationFileTime` **and** `Q.executablePath` matches -> **`SAME_PROCESS_STILL_ALIVE`** (MUST fail closed — never touch locks of a live process!).
   - Otherwise (`Q.creationFileTime !== prev.creationFileTime` or `executablePath`/`commandLineHash` differs) -> **`PID_REUSED_BY_UNRELATED_PROCESS`**.
3. If OS lookup fails with `AccessDenied` or WMI/CIM failure -> **`PROCESS_STATUS_INDETERMINATE`** -> **MUST FAIL CLOSED**!

---

## 5. Unverified Assumptions & Remaining Edge Cases

- `[Unverified Assumption]` **Fast Startup (`BootType = 0x1`)**: Not tested on `Workstation-1` (`HiberbootEnabled = 0`). Phase 2 will treat `BootType = 0x1` without `Kernel-General` `12` advancement as fail-closed until tested on a Fast-Startup-enabled physical Windows host.
- `[Unverified Assumption]` **Non-Interactive Logon Context**: If an operator launches `agent-daemon.js` from a non-interactive SSH/WinRM session without `Administrators` or `Event Log Readers` membership, `wevtutil qe System` may return Access Denied (`IU` ACE absent). Design ensures this fails closed cleanly with `BOOT_IDENTITY_UNAVAILABLE` rather than falling back to insecure heuristics.
- `[Unverified Assumption]` **Event Log Wrapping**: If a system runs continuously long enough for `System.evtx` to overwrite `Kernel-General` `12` *before* the daemon first starts, `wevtutil` will not find Event ID `12` and will fail closed cleanly for operator audit.
