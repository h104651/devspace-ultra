param(
    [Parameter(Mandatory=$true)][string]$LiteralPath,
    [switch]$ConfirmMigrate,
    [string]$AuditOutputPath = ''
)
$ErrorActionPreference = 'Stop'

function Assert-NoReparsePointsOnPath([string]$TargetPath, [switch]$AllowMissingLeaf) {
    $ancestor = $TargetPath
    while ($ancestor) {
        try {
            $attrs = [IO.File]::GetAttributes($ancestor)
            if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Reparse point detected on path or ancestor: '$ancestor'"
            }
        } catch {
            $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException } else { $_.Exception }
            if ($AllowMissingLeaf -and ($inner -is [System.IO.FileNotFoundException] -or $inner -is [System.IO.DirectoryNotFoundException])) {
                # Missing leaf/intermediate not yet created; continue checking ancestors.
            } else {
                throw
            }
        }
        $next = [IO.Path]::GetDirectoryName($ancestor)
        if (-not $next -or $next -eq $ancestor) { break }
        $ancestor = $next
    }
}

function Get-DirectoryAclSnapshot([string]$PathToInspect) {
    $acl = Get-Acl -LiteralPath $PathToInspect
    $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    $ownerName = try {
        $acl.GetOwner([System.Security.Principal.NTAccount]).Value
    } catch {
        $ownerSid
    }
    $rules = @()
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        $rules += [ordered]@{
            identitySid = $rule.IdentityReference.Value
            accessControlType = $rule.AccessControlType.ToString()
            fileSystemRights = $rule.FileSystemRights.ToString()
            isInherited = [bool]$rule.IsInherited
            inheritanceFlags = $rule.InheritanceFlags.ToString()
            propagationFlags = $rule.PropagationFlags.ToString()
        }
    }

    $directChildren = @(Get-ChildItem -LiteralPath $PathToInspect -Force -ErrorAction Stop)
    $childCount = $directChildren.Count

    # Iterative tree inventory (explicitly avoids any recursive ACL mutation).
    $queue = [System.Collections.Generic.Queue[string]]::new()
    $queue.Enqueue($PathToInspect)
    $inventoryLines = [System.Collections.Generic.List[string]]::new()
    $totalSubdirs = 0
    $totalFiles = 0
    $totalBytes = [int64]0
    $protectedChildDirs = 0
    $inheritedChildDirs = 0
    $rootNorm = $PathToInspect.TrimEnd('\')

    while ($queue.Count -gt 0) {
        $curDir = $queue.Dequeue()
        $entries = @(Get-ChildItem -LiteralPath $curDir -Force -ErrorAction Stop)
        foreach ($entry in $entries) {
            $rel = if ($entry.FullName.Length -gt $rootNorm.Length) {
                $entry.FullName.Substring($rootNorm.Length).TrimStart('\')
            } else {
                $entry.Name
            }
            if ($entry.PSIsContainer) {
                $totalSubdirs++
                $inventoryLines.Add("D|$rel")
                try {
                    $subAcl = Get-Acl -LiteralPath $entry.FullName
                    if ($subAcl.AreAccessRulesProtected) { $protectedChildDirs++ } else { $inheritedChildDirs++ }
                } catch {}
                if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
                    $queue.Enqueue($entry.FullName)
                }
            } else {
                $totalFiles++
                $totalBytes += [int64]$entry.Length
                $inventoryLines.Add("F|$rel|$($entry.Length)|$($entry.LastWriteTimeUtc.ToString('o'))")
            }
        }
    }

    $sortedLines = $inventoryLines | Sort-Object
    $manifestText = ($sortedLines -join "`n")
    $shaBytes = [System.Security.Cryptography.SHA256]::Create().ComputeHash([System.Text.Encoding]::UTF8.GetBytes($manifestText))
    $manifestSha = ([System.BitConverter]::ToString($shaBytes)).Replace('-', '').ToLowerInvariant()

    return [ordered]@{
        ownerSid = $ownerSid
        ownerName = $ownerName
        areAccessRulesProtected = [bool]$acl.AreAccessRulesProtected
        sddl = $acl.Sddl
        childItemCount = $childCount
        totalSubdirs = $totalSubdirs
        totalFiles = $totalFiles
        totalBytes = $totalBytes
        protectedChildDirs = $protectedChildDirs
        inheritedChildDirs = $inheritedChildDirs
        dataInventorySha256 = $manifestSha
        accessRules = $rules
    }
}

function Invoke-OfficialPrivateAclValidator([string]$PathToValidate) {
    $root = if ($env:SystemRoot) { $env:SystemRoot } elseif ($env:WINDIR) { $env:WINDIR } else { throw 'SystemRoot missing.' }
    $ps51 = Join-Path $root 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $validator = Join-Path $PSScriptRoot 'ipc-private-acl.ps1'
    if (-not (Test-Path -LiteralPath $validator -PathType Leaf)) {
        throw "Official validator missing: '$validator'"
    }
    $prevModulePath = $env:PSModulePath
    try {
        $env:PSModulePath = Join-Path $root 'System32\WindowsPowerShell\v1.0\Modules'
        $out = & $ps51 -NoProfile -NonInteractive -InputFormat None -ExecutionPolicy Bypass -File $validator -LiteralPath $PathToValidate -Kind Directory 2>&1
        $exitCode = $LASTEXITCODE
        return [ordered]@{
            exitCode = $exitCode
            output = ($out | Out-String).Trim()
        }
    } finally {
        if ($null -eq $prevModulePath) {
            Remove-Item Env:PSModulePath -ErrorAction SilentlyContinue
        } else {
            $env:PSModulePath = $prevModulePath
        }
    }
}

function Write-NewAuditFile([string]$PathToWrite, [string]$Content) {
    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    $bytes = $utf8NoBom.GetBytes($Content)
    $fs = [System.IO.File]::Open($PathToWrite, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try {
        $fs.Write($bytes, 0, $bytes.Length)
        $fs.Flush($true)
    } finally {
        $fs.Dispose()
    }
}

$state = 'INIT'
$stateHistory = [System.Collections.Generic.List[string]]::new()
function Set-MigrationState([string]$NextState) {
    $script:state = $NextState
    $script:stateHistory.Add($NextState)
}

$full = $null
$preAuditPath = $null
$preAuditCreatedByUs = $false
$beforeSnapshot = $null
$afterSnapshot = $null
$aclMutated = $false
$mutationUncertain = $false
$alreadyProtected = $false
$validatorVerified = $false
$auditCommitted = $false
$operatorReconciliationRequired = $false
$currentSidValue = $null

try {
    if (-not $ConfirmMigrate) {
        throw 'Explicit -ConfirmMigrate switch required. Refusing unconfirmed ACL migration.'
    }
    $full = [IO.Path]::GetFullPath($LiteralPath)
    if ($full -notmatch '^[A-Za-z]:\\') {
        throw 'Private directory migration requires a local drive path.'
    }
    if (-not [IO.Directory]::Exists($full)) {
        throw "Target directory does not exist: '$full'"
    }

    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $currentSidValue = $currentSid.Value
    $trusted = @($currentSid.Value, 'S-1-5-18', 'S-1-5-32-544')

    # Verify target and every ancestor have zero reparse points.
    Assert-NoReparsePointsOnPath -TargetPath $full
    $targetAttrs = [IO.File]::GetAttributes($full)
    if (($targetAttrs -band [IO.FileAttributes]::Directory) -eq 0) {
        throw "Target is not a directory: '$full'"
    }

    # Verify parent directory has trusted owner and no untrusted replacement permissions.
    $parent = [IO.Path]::GetDirectoryName($full)
    if (-not $parent -or -not [IO.Directory]::Exists($parent)) {
        throw 'Target parent directory does not exist.'
    }
    $parentAcl = Get-Acl -LiteralPath $parent
    $parentOwnerSid = $parentAcl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($trusted -notcontains $parentOwnerSid) {
        throw "Untrusted parent owner '$parentOwnerSid'; refusing migration."
    }
    $danger = [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
              [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor
              [System.Security.AccessControl.FileSystemRights]::TakeOwnership
    foreach ($rule in $parentAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value -and
            ($rule.FileSystemRights -band $danger) -ne 0 -and
            ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) {
            throw "Untrusted parent replacement permission for '$($rule.IdentityReference.Value)'; refusing migration."
        }
    }

    # Validate audit destination BEFORE inspecting/mutating or risking overwriting existing files.
    if ($AuditOutputPath) {
        if ($AuditOutputPath.TrimEnd() -match '[\\/]$') {
            throw 'AuditOutputPath must reference a file path, not a directory.'
        }
        $auditFull = [IO.Path]::GetFullPath($AuditOutputPath)
        if ($auditFull -notmatch '^[A-Za-z]:\\') {
            throw 'AuditOutputPath must be a local drive file path.'
        }
        $targetPrefix = $full.TrimEnd('\') + '\'
        if ($auditFull.Equals($full.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase) -or
            $auditFull.StartsWith($targetPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw 'AuditOutputPath must not be the target directory or reside inside it.'
        }
        Assert-NoReparsePointsOnPath -TargetPath $auditFull -AllowMissingLeaf
        if ([IO.File]::Exists($auditFull) -or [IO.Directory]::Exists($auditFull)) {
            throw "AuditOutputPath already exists; refusing to overwrite: '$auditFull'"
        }
        $auditDir = [IO.Path]::GetDirectoryName($auditFull)
        if (-not $auditDir) {
            throw 'AuditOutputPath parent directory is invalid.'
        }
        if ([IO.File]::Exists($auditDir)) {
            throw "AuditOutputPath parent is a file, not a directory: '$auditDir'"
        }
        if (-not [IO.Directory]::Exists($auditDir)) {
            [void][IO.Directory]::CreateDirectory($auditDir)
        }
        Assert-NoReparsePointsOnPath -TargetPath $auditDir
        $preAuditPath = $auditFull
    } else {
        $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
        Assert-NoReparsePointsOnPath -TargetPath $tempRoot
        $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ')
        $rand = [Guid]::NewGuid().ToString('N').Substring(0, 8)
        $preAuditPath = Join-Path $tempRoot "devspace-ultra-acl-audit-${stamp}-${rand}.json"
    }

    # Inspect target ACL BEFORE any mutation. Never force-takeover untrusted owners or rewrite unknown ACEs.
    $aclBeforeObj = Get-Acl -LiteralPath $full
    $targetOwnerSid = $aclBeforeObj.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($trusted -notcontains $targetOwnerSid) {
        throw "Untrusted target owner '$targetOwnerSid'; refusing forced ownership takeover."
    }

    $currentUserHasFull = $false
    foreach ($rule in $aclBeforeObj.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Deny') {
            throw "Unexpected Deny ACE for '$($rule.IdentityReference.Value)'; refusing automatic ACL migration."
        }
        if ($rule.AccessControlType -eq 'Allow') {
            if ($trusted -notcontains $rule.IdentityReference.Value) {
                throw "Untrusted Allow ACE for '$($rule.IdentityReference.Value)'; refusing automatic ACL migration."
            }
            if ($rule.IdentityReference.Value -eq $currentSid.Value -and
                ($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq [System.Security.AccessControl.FileSystemRights]::FullControl -and
                ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) {
                $currentUserHasFull = $true
            }
        }
    }
    if (-not $currentUserHasFull) {
        throw 'Current user does not already hold FullControl on target directory; refusing migration.'
    }

    $beforeSnapshot = Get-DirectoryAclSnapshot $full
    $alreadyProtected = [bool]$aclBeforeObj.AreAccessRulesProtected
    Set-MigrationState 'PRECHECK_VERIFIED'

    # Persist pre-mutation evidence to disk BEFORE attempting any ACL change.
    $preAuditRecord = [ordered]@{
        ok = $null
        state = 'PRE_MUTATION_AUDIT_PERSISTED'
        stateHistory = @($stateHistory) + @('PRE_MUTATION_AUDIT_PERSISTED')
        path = $full
        migrated = $false
        aclMutated = $false
        mutationUncertain = $false
        alreadyProtected = $alreadyProtected
        operatorReconciliationRequired = $false
        recursiveMutation = $false
        childAclInheritanceNote = 'Target Backup Root DACL only; Windows NTFS inheritance propagation may update unprotected child objects while protected child objects and all child data remain unchanged.'
        recordedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        runningUserSid = $currentSid.Value
        before = $beforeSnapshot
    }
    Write-NewAuditFile -PathToWrite $preAuditPath -Content (($preAuditRecord | ConvertTo-Json -Depth 8) + "`n")
    $preAuditCreatedByUs = $true
    Set-MigrationState 'PRE_MUTATION_AUDIT_PERSISTED'

    if (-not $alreadyProtected) {
        # Non-recursive DACL hardening on the target Backup Root directory only.
        # Note: Windows NTFS inheritance propagation updates unprotected children; protected children and all child data remain untouched.
        $newAcl = Get-Acl -LiteralPath $full
        $newAcl.SetAccessRuleProtection($true, $false)
        foreach ($existingRule in @($newAcl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))) {
            [void]$newAcl.RemoveAccessRuleSpecific($existingRule)
        }
        $uniqueTrusted = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($value in $trusted) { [void]$uniqueTrusted.Add($value) }
        foreach ($value in $uniqueTrusted) {
            $identity = [System.Security.Principal.SecurityIdentifier]::new($value)
            $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
            $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
                $identity,
                [System.Security.AccessControl.FileSystemRights]::FullControl,
                $inherit,
                [System.Security.AccessControl.PropagationFlags]::None,
                [System.Security.AccessControl.AccessControlType]::Allow
            )
            $newAcl.AddAccessRule($rule)
        }

        Set-MigrationState 'ACL_MUTATION_ATTEMPTED'
        try {
            Set-Acl -LiteralPath $full -AclObject $newAcl
        } catch {
            $setErr = $_
            # Re-inspect actual directory ACL to report true mutation state (never assume unmutated!).
            try {
                $probeSnap = Get-DirectoryAclSnapshot $full
                $afterSnapshot = $probeSnap
                if ($probeSnap.sddl -ne $beforeSnapshot.sddl -or $probeSnap.areAccessRulesProtected) {
                    $aclMutated = $true
                    $operatorReconciliationRequired = $true
                    Set-MigrationState 'ACL_MUTATED'
                } else {
                    $aclMutated = $false
                }
            } catch {
                $mutationUncertain = $true
                $operatorReconciliationRequired = $true
                Set-MigrationState 'MUTATION_UNCERTAIN'
            }
            throw $setErr
        }

        try {
            $postSnap = Get-DirectoryAclSnapshot $full
            $afterSnapshot = $postSnap
            if ($postSnap.areAccessRulesProtected -or $postSnap.sddl -ne $beforeSnapshot.sddl) {
                $aclMutated = $true
                Set-MigrationState 'ACL_MUTATED'
            } else {
                $mutationUncertain = $true
                $operatorReconciliationRequired = $true
                Set-MigrationState 'MUTATION_UNCERTAIN'
                throw 'Set-Acl completed without observable protected DACL change; operator reconciliation required.'
            }
        } catch {
            if (-not $aclMutated -and -not $mutationUncertain) {
                $mutationUncertain = $true
                $operatorReconciliationRequired = $true
                Set-MigrationState 'MUTATION_UNCERTAIN'
            }
            throw
        }
    }

    $validation = Invoke-OfficialPrivateAclValidator $full
    if ($validation.exitCode -ne 0) {
        if ($aclMutated) {
            $operatorReconciliationRequired = $true
        }
        throw "Official ipc-private-acl.ps1 validation failed after migration check: $($validation.output)"
    }
    $afterSnapshot = Get-DirectoryAclSnapshot $full
    $validatorVerified = $true
    Set-MigrationState 'VALIDATOR_VERIFIED'

    $childDataPreserved = ($beforeSnapshot.dataInventorySha256 -eq $afterSnapshot.dataInventorySha256)
    if (-not $childDataPreserved) {
        $operatorReconciliationRequired = $true
        throw 'Child data inventory SHA-256 mismatch detected after ACL migration.'
    }

    $committedHistory = @($stateHistory) + @('AUDIT_COMMITTED')
    $audit = [ordered]@{
        ok = $true
        state = 'AUDIT_COMMITTED'
        stateHistory = $committedHistory
        path = $full
        migrated = $aclMutated
        aclMutated = $aclMutated
        mutationUncertain = $false
        alreadyProtected = $alreadyProtected
        validatorVerified = $true
        auditCommitted = $true
        operatorReconciliationRequired = $false
        recursiveMutation = $false
        childAclInheritanceNote = 'Target Backup Root DACL only; Windows NTFS inheritance propagation may update unprotected child objects while protected child objects and all child data remain unchanged.'
        childDataPreserved = $childDataPreserved
        ownerChanged = ($beforeSnapshot.ownerSid -ne $afterSnapshot.ownerSid)
        auditFilePath = $preAuditPath
        recordedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        runningUserSid = $currentSid.Value
        validatorExitCode = $validation.exitCode
        before = $beforeSnapshot
        after = $afterSnapshot
    }
    $json = $audit | ConvertTo-Json -Depth 8
    try {
        [IO.File]::WriteAllText($preAuditPath, $json + "`n", [System.Text.UTF8Encoding]::new($false))
    } catch {
        $operatorReconciliationRequired = $true
        throw "Final audit commit write failed (pre-mutation audit preserved at '$preAuditPath'): $($_.Exception.Message)"
    }
    $auditCommitted = $true
    Set-MigrationState 'AUDIT_COMMITTED'
    Write-Output $json
    exit 0
} catch {
    $needsReconcile = ($aclMutated -or $mutationUncertain -or $operatorReconciliationRequired)
    $errAudit = [ordered]@{
        ok = $false
        state = $state
        stateHistory = @($stateHistory)
        path = if ($full) { $full } else { $LiteralPath }
        migrated = $aclMutated
        aclMutated = $aclMutated
        mutationUncertain = $mutationUncertain
        alreadyProtected = $alreadyProtected
        validatorVerified = $validatorVerified
        auditCommitted = $auditCommitted
        operatorReconciliationRequired = $needsReconcile
        error = $_.Exception.Message
        recordedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
    }
    if ($currentSidValue) { $errAudit.runningUserSid = $currentSidValue }
    if ($preAuditCreatedByUs -and $preAuditPath) { $errAudit.auditFilePath = $preAuditPath }
    if ($beforeSnapshot) { $errAudit.before = $beforeSnapshot }
    if ($afterSnapshot) { $errAudit.after = $afterSnapshot }

    # Never overwrite an existing audit file we did not create, and preserve pre-mutation snapshot if final write fails.
    if ($preAuditCreatedByUs -and $preAuditPath) {
        try {
            [IO.File]::WriteAllText($preAuditPath, ($errAudit | ConvertTo-Json -Depth 8) + "`n", [System.Text.UTF8Encoding]::new($false))
        } catch {
            $errAudit.auditUpdateError = $_.Exception.Message
        }
    }
    [Console]::Error.WriteLine(($errAudit | ConvertTo-Json -Depth 8))
    exit 1
}
