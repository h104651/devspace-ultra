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

function Get-BytesSha256Hex([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hashBytes = $sha.ComputeHash($Bytes)
        return ([System.BitConverter]::ToString($hashBytes)).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function New-PrivateDirectorySecurity([System.Security.Principal.SecurityIdentifier]$CurrentSid, [string[]]$TrustedSids) {
    $security = [System.Security.AccessControl.DirectorySecurity]::new()
    $security.SetAccessRuleProtection($true, $false)
    $uniqueTrusted = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($value in $TrustedSids) { [void]$uniqueTrusted.Add($value) }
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
        $security.AddAccessRule($rule)
    }
    return $security
}

function New-PrivateFileSecurity([System.Security.Principal.SecurityIdentifier]$CurrentSid, [string[]]$TrustedSids) {
    $security = [System.Security.AccessControl.FileSecurity]::new()
    $security.SetAccessRuleProtection($true, $false)
    $uniqueTrusted = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($value in $TrustedSids) { [void]$uniqueTrusted.Add($value) }
    foreach ($value in $uniqueTrusted) {
        $identity = [System.Security.Principal.SecurityIdentifier]::new($value)
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
            $identity,
            [System.Security.AccessControl.FileSystemRights]::FullControl,
            [System.Security.AccessControl.InheritanceFlags]::None,
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow
        )
        $security.AddAccessRule($rule)
    }
    return $security
}

function Assert-TrustedParentDirectory(
    [string]$ParentPath,
    [System.Security.Principal.SecurityIdentifier]$CurrentSid,
    [string[]]$TrustedSids,
    [switch]$AllowAppContainerTempSid
) {
    if (-not $ParentPath -or -not [IO.Directory]::Exists($ParentPath)) {
        throw "Parent directory does not exist: '$ParentPath'"
    }
    Assert-NoReparsePointsOnPath -TargetPath $ParentPath
    $parentAcl = Get-Acl -LiteralPath $ParentPath
    $parentOwnerSid = $parentAcl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($TrustedSids -notcontains $parentOwnerSid) {
        throw "Untrusted parent owner '$parentOwnerSid' on '$ParentPath'; refusing operation."
    }
    $danger = [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
              [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor
              [System.Security.AccessControl.FileSystemRights]::TakeOwnership -bor
              [System.Security.AccessControl.FileSystemRights]::Delete
    foreach ($rule in $parentAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        $sidVal = $rule.IdentityReference.Value
        if ($rule.AccessControlType -eq 'Deny' -and $sidVal -eq $CurrentSid.Value -and
            ($rule.FileSystemRights -band ($danger -bor [System.Security.AccessControl.FileSystemRights]::CreateDirectories -bor [System.Security.AccessControl.FileSystemRights]::WriteData)) -ne 0 -and
            ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) {
            throw "Unexpected Deny ACE for current user on parent '$ParentPath'."
        }
        if ($rule.AccessControlType -eq 'Allow' -and $TrustedSids -notcontains $sidVal -and
            ($rule.FileSystemRights -band $danger) -ne 0 -and
            ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) {
            if ($AllowAppContainerTempSid -and $sidVal -like 'S-1-15-3-*') { continue }
            throw "Untrusted parent replacement permission for '$sidVal' on '$ParentPath'; refusing operation."
        }
    }
}

function Assert-TrustedAuditDirectory(
    [string]$DirPath,
    [System.Security.Principal.SecurityIdentifier]$CurrentSid,
    [string[]]$TrustedSids
) {
    if (-not [IO.Directory]::Exists($DirPath)) {
        throw "Audit destination directory does not exist: '$DirPath'"
    }
    Assert-NoReparsePointsOnPath -TargetPath $DirPath
    $attrs = [IO.File]::GetAttributes($DirPath)
    if (($attrs -band [IO.FileAttributes]::Directory) -eq 0) {
        throw "Audit destination is not a directory: '$DirPath'"
    }
    $acl = Get-Acl -LiteralPath $DirPath
    $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($TrustedSids -notcontains $ownerSid) {
        throw "Untrusted audit directory owner '$ownerSid' on '$DirPath'."
    }
    $writeOrReplace = [System.Security.AccessControl.FileSystemRights]::WriteData -bor
                      [System.Security.AccessControl.FileSystemRights]::CreateFiles -bor
                      [System.Security.AccessControl.FileSystemRights]::AppendData -bor
                      [System.Security.AccessControl.FileSystemRights]::CreateDirectories -bor
                      [System.Security.AccessControl.FileSystemRights]::Delete -bor
                      [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
                      [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor
                      [System.Security.AccessControl.FileSystemRights]::TakeOwnership
    $currentCanWrite = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        $sidVal = $rule.IdentityReference.Value
        $isInheritOnly = ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0
        if ($isInheritOnly) { continue }
        if ($rule.AccessControlType -eq 'Deny') {
            if (($TrustedSids -contains $sidVal -or $sidVal -eq $CurrentSid.Value) -and
                ($rule.FileSystemRights -band $writeOrReplace) -ne 0) {
                throw "Deny ACE blocks trusted audit write/control on '$DirPath' for '$sidVal'."
            }
            continue
        }
        if ($TrustedSids -notcontains $sidVal) {
            if (($rule.FileSystemRights -band $writeOrReplace) -ne 0) {
                throw "Untrusted write/replacement permission for '$sidVal' on audit directory '$DirPath'."
            }
        } elseif ($sidVal -eq $CurrentSid.Value) {
            $req = [System.Security.AccessControl.FileSystemRights]::CreateFiles -bor [System.Security.AccessControl.FileSystemRights]::WriteData
            if (($rule.FileSystemRights -band $req) -eq $req) {
                $currentCanWrite = $true
            }
        }
    }
    if (-not $currentCanWrite) {
        throw "Current user lacks CreateFiles/WriteData permission on audit directory '$DirPath'."
    }
}

function Assert-TrustedAuditFile(
    [string]$FilePath,
    [System.Security.Principal.SecurityIdentifier]$CurrentSid,
    [string[]]$TrustedSids
) {
    if (-not [IO.File]::Exists($FilePath)) {
        throw "Expected audit file missing: '$FilePath'"
    }
    Assert-NoReparsePointsOnPath -TargetPath $FilePath
    $attrs = [IO.File]::GetAttributes($FilePath)
    if (($attrs -band [IO.FileAttributes]::Directory) -ne 0 -or ($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Audit file has unexpected attributes: '$FilePath'"
    }
    $acl = [IO.File]::GetAccessControl($FilePath)
    $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($TrustedSids -notcontains $ownerSid) {
        throw "Untrusted audit file owner '$ownerSid' on '$FilePath'."
    }
    $userCanRead = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        $sidVal = $rule.IdentityReference.Value
        if ($rule.AccessControlType -eq 'Deny') {
            if ($TrustedSids -contains $sidVal -or $sidVal -eq $CurrentSid.Value) {
                throw "Unexpected Deny ACE on audit file '$FilePath' for '$sidVal'."
            }
            continue
        }
        if ($TrustedSids -notcontains $sidVal) {
            throw "Untrusted Allow ACE '$sidVal' on audit file '$FilePath'."
        }
        if ($sidVal -eq $CurrentSid.Value -and
            ($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::ReadData) -eq [System.Security.AccessControl.FileSystemRights]::ReadData) {
            $userCanRead = $true
        }
    }
    if (-not $userCanRead) {
        throw "Current user cannot read audit file '$FilePath'."
    }
}

function Resolve-AuditFileSet([string]$BaseOutputPath) {
    $dir = [IO.Path]::GetDirectoryName($BaseOutputPath)
    $stem = [IO.Path]::GetFileNameWithoutExtension($BaseOutputPath)
    $ext = [IO.Path]::GetExtension($BaseOutputPath)
    if (-not $dir -or -not $stem) {
        throw "AuditOutputPath must specify a valid directory and filename: '$BaseOutputPath'"
    }
    return [ordered]@{
        auditDir = $dir
        prePath = Join-Path $dir "${stem}.pre-mutation${ext}"
        finalPath = $BaseOutputPath
        errorPath = Join-Path $dir "${stem}.error${ext}"
    }
}

function Write-AuditStreamBytes([System.IO.FileStream]$Stream, [byte[]]$Bytes, [string]$AuditRole) {
    $Stream.Write($Bytes, 0, $Bytes.Length)
    $Stream.Flush($true)
}

function Commit-ImmutableAuditStageFile([string]$StagePath, [string]$TargetPath, [string]$AuditRole) {
    Assert-NoReparsePointsOnPath -TargetPath $TargetPath -AllowMissingLeaf
    if ([IO.File]::Exists($TargetPath) -or [IO.Directory]::Exists($TargetPath)) {
        throw "Audit target already exists; refusing to overwrite: '$TargetPath'"
    }
    [IO.File]::Move($StagePath, $TargetPath)
}

function Write-ImmutableAuditFile(
    [string]$TargetPath,
    [string]$Content,
    [string]$AuditRole,
    [System.Security.Principal.SecurityIdentifier]$CurrentSid,
    [string[]]$TrustedSids
) {
    $auditDir = [IO.Path]::GetDirectoryName($TargetPath)
    Assert-TrustedAuditDirectory -DirPath $auditDir -CurrentSid $CurrentSid -TrustedSids $TrustedSids
    Assert-NoReparsePointsOnPath -TargetPath $TargetPath -AllowMissingLeaf
    if ([IO.File]::Exists($TargetPath) -or [IO.Directory]::Exists($TargetPath)) {
        throw "Audit target already exists; refusing to overwrite: '$TargetPath'"
    }

    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    $bytes = $utf8NoBom.GetBytes($Content)
    $stagePath = Join-Path $auditDir ('.tmp-audit-' + [Guid]::NewGuid().ToString('N').Substring(0, 12) + '.json')
    $fs = $null
    try {
        $fs = [System.IO.File]::Open($stagePath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        Write-AuditStreamBytes -Stream $fs -Bytes $bytes -AuditRole $AuditRole
        $fs.Dispose()
        $fs = $null

        $fileSec = New-PrivateFileSecurity -CurrentSid $CurrentSid -TrustedSids $TrustedSids
        [IO.File]::SetAccessControl($stagePath, $fileSec)
        Commit-ImmutableAuditStageFile -StagePath $stagePath -TargetPath $TargetPath -AuditRole $AuditRole
        Assert-TrustedAuditFile -FilePath $TargetPath -CurrentSid $CurrentSid -TrustedSids $TrustedSids
    } catch {
        if ($fs) {
            try { $fs.Dispose() } catch {}
            $fs = $null
        }
        if ([IO.File]::Exists($stagePath)) {
            try { [IO.File]::SetAttributes($stagePath, [IO.FileAttributes]::Normal) } catch {}
            try { [IO.File]::Delete($stagePath) } catch {}
        }
        throw
    }
    return [ordered]@{
        path = $TargetPath
        bytes = $bytes.Length
        sha256 = (Get-BytesSha256Hex $bytes)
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

$state = 'INIT'
$stateHistory = [System.Collections.Generic.List[string]]::new()
function Set-MigrationState([string]$NextState) {
    $script:state = $NextState
    $script:stateHistory.Add($NextState)
}

$full = $null
$preAuditPath = $null
$finalAuditPath = $null
$errorAuditPath = $null
$preAuditCreatedByUs = $false
$preAuditSha256 = $null
$beforeSnapshot = $null
$afterSnapshot = $null
$aclMutated = $false
$mutationUncertain = $false
$alreadyProtected = $false
$validatorVerified = $false
$auditCommitted = $false
$operatorReconciliationRequired = $false
$currentSid = $null
$currentSidValue = $null
$trusted = $null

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
    Assert-TrustedParentDirectory -ParentPath $parent -CurrentSid $currentSid -TrustedSids $trusted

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
        $auditFiles = Resolve-AuditFileSet -BaseOutputPath $auditFull
        foreach ($candidate in @($auditFiles.finalPath, $auditFiles.prePath, $auditFiles.errorPath)) {
            Assert-NoReparsePointsOnPath -TargetPath $candidate -AllowMissingLeaf
            if ([IO.File]::Exists($candidate) -or [IO.Directory]::Exists($candidate)) {
                throw "AuditOutputPath target or sibling already exists; refusing to overwrite: '$candidate'"
            }
        }
        $auditDir = $auditFiles.auditDir
        if ([IO.File]::Exists($auditDir)) {
            throw "AuditOutputPath parent is a file, not a directory: '$auditDir'"
        }
        $existingParent = $auditDir
        while ($existingParent -and -not [IO.Directory]::Exists($existingParent)) {
            if ([IO.File]::Exists($existingParent)) {
                throw "AuditOutputPath ancestor is a file, not a directory: '$existingParent'"
            }
            $existingParent = [IO.Path]::GetDirectoryName($existingParent)
        }
        Assert-TrustedParentDirectory -ParentPath $existingParent -CurrentSid $currentSid -TrustedSids $trusted
        if (-not [IO.Directory]::Exists($auditDir)) {
            $dirSec = New-PrivateDirectorySecurity -CurrentSid $currentSid -TrustedSids $trusted
            [void][IO.Directory]::CreateDirectory($auditDir, $dirSec)
        } else {
            $auditDirParent = [IO.Path]::GetDirectoryName($auditDir)
            if ($auditDirParent) {
                Assert-TrustedParentDirectory -ParentPath $auditDirParent -CurrentSid $currentSid -TrustedSids $trusted
            }
        }
        Assert-TrustedAuditDirectory -DirPath $auditDir -CurrentSid $currentSid -TrustedSids $trusted
        $preAuditPath = $auditFiles.prePath
        $finalAuditPath = $auditFiles.finalPath
        $errorAuditPath = $auditFiles.errorPath
    } else {
        $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
        Assert-TrustedParentDirectory -ParentPath $tempRoot -CurrentSid $currentSid -TrustedSids $trusted -AllowAppContainerTempSid
        $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ')
        $rand = [Guid]::NewGuid().ToString('N').Substring(0, 8)
        $autoAuditDir = Join-Path $tempRoot "devspace-ultra-acl-audit-${stamp}-${rand}"
        $dirSec = New-PrivateDirectorySecurity -CurrentSid $currentSid -TrustedSids $trusted
        [void][IO.Directory]::CreateDirectory($autoAuditDir, $dirSec)
        Assert-TrustedAuditDirectory -DirPath $autoAuditDir -CurrentSid $currentSid -TrustedSids $trusted
        $auditFiles = Resolve-AuditFileSet -BaseOutputPath (Join-Path $autoAuditDir 'audit.json')
        $preAuditPath = $auditFiles.prePath
        $finalAuditPath = $auditFiles.finalPath
        $errorAuditPath = $auditFiles.errorPath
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

    # Persist immutable pre-mutation evidence to its own file BEFORE attempting any ACL change.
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
        preMutationAuditPath = $preAuditPath
        finalAuditPath = $finalAuditPath
        errorAuditPath = $errorAuditPath
        recordedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        runningUserSid = $currentSid.Value
        before = $beforeSnapshot
    }
    $preWriteRes = Write-ImmutableAuditFile -TargetPath $preAuditPath -Content (($preAuditRecord | ConvertTo-Json -Depth 8) + "`n") -AuditRole 'PreMutation' -CurrentSid $currentSid -TrustedSids $trusted
    $preAuditCreatedByUs = $true
    $preAuditSha256 = $preWriteRes.sha256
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

    # Verify immutable pre-mutation audit remains intact and trusted before committing separate final audit.
    Assert-TrustedAuditFile -FilePath $preAuditPath -CurrentSid $currentSid -TrustedSids $trusted
    $currentPreSha = Get-BytesSha256Hex ([IO.File]::ReadAllBytes($preAuditPath))
    if ($currentPreSha -ne $preAuditSha256) {
        $operatorReconciliationRequired = $true
        throw "Pre-mutation audit integrity mismatch before final commit ('$preAuditPath')."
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
        auditFilePath = $finalAuditPath
        preMutationAuditPath = $preAuditPath
        preMutationAuditSha256 = $preAuditSha256
        recordedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        runningUserSid = $currentSid.Value
        validatorExitCode = $validation.exitCode
        before = $beforeSnapshot
        after = $afterSnapshot
    }
    $json = $audit | ConvertTo-Json -Depth 8
    try {
        [void](Write-ImmutableAuditFile -TargetPath $finalAuditPath -Content ($json + "`n") -AuditRole 'Final' -CurrentSid $currentSid -TrustedSids $trusted)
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
    if ($preAuditCreatedByUs -and $preAuditPath) {
        $errAudit.preMutationAuditPath = $preAuditPath
        if ($preAuditSha256) { $errAudit.preMutationAuditSha256 = $preAuditSha256 }
    }
    if ($beforeSnapshot) { $errAudit.before = $beforeSnapshot }
    if ($afterSnapshot) { $errAudit.after = $afterSnapshot }

    # Never modify/overwrite pre-mutation audit or any existing file; persist error audit to its own separate file.
    if ($preAuditCreatedByUs -and $errorAuditPath -and $currentSid -and $trusted) {
        try {
            $errJson = ($errAudit | ConvertTo-Json -Depth 8) + "`n"
            $errWriteRes = Write-ImmutableAuditFile -TargetPath $errorAuditPath -Content $errJson -AuditRole 'Error' -CurrentSid $currentSid -TrustedSids $trusted
            $errAudit.errorAuditPath = $errWriteRes.path
            $errAudit.auditFilePath = $errWriteRes.path
        } catch {
            $errAudit.errorAuditWriteError = $_.Exception.Message
            $errAudit.auditUpdateError = $_.Exception.Message
            $errAudit.operatorReconciliationRequired = $true
        }
    }
    [Console]::Error.WriteLine(($errAudit | ConvertTo-Json -Depth 8))
    exit 1
}
