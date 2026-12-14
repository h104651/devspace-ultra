param(
    [Parameter(Mandatory=$true)][string]$LiteralPath,
    [switch]$ConfirmMigrate,
    [string]$AuditOutputPath = ''
)
$ErrorActionPreference = 'Stop'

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
    $childCount = @(Get-ChildItem -LiteralPath $PathToInspect -Force -ErrorAction Stop).Count
    return [ordered]@{
        ownerSid = $ownerSid
        ownerName = $ownerName
        areAccessRulesProtected = [bool]$acl.AreAccessRulesProtected
        sddl = $acl.Sddl
        childItemCount = $childCount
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
    $trusted = @($currentSid.Value, 'S-1-5-18', 'S-1-5-32-544')

    # Verify target and every ancestor have zero reparse points.
    $ancestor = $full
    while ($ancestor) {
        $attrs = [IO.File]::GetAttributes($ancestor)
        if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Reparse point detected on path or ancestor: '$ancestor'"
        }
        if ($ancestor -eq $full -and ($attrs -band [IO.FileAttributes]::Directory) -eq 0) {
            throw "Target is not a directory: '$full'"
        }
        $next = [IO.Path]::GetDirectoryName($ancestor)
        if (-not $next -or $next -eq $ancestor) { break }
        $ancestor = $next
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
    $migrated = $false
    $alreadyProtected = [bool]$aclBeforeObj.AreAccessRulesProtected

    if (-not $alreadyProtected) {
        # Non-recursive DACL hardening on the target Backup Root directory only.
        # Child entries and existing data are untouched.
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
        Set-Acl -LiteralPath $full -AclObject $newAcl
        $migrated = $true
    }

    $validation = Invoke-OfficialPrivateAclValidator $full
    if ($validation.exitCode -ne 0) {
        throw "Official ipc-private-acl.ps1 validation failed after migration check: $($validation.output)"
    }
    $afterSnapshot = Get-DirectoryAclSnapshot $full

    $audit = [ordered]@{
        ok = $true
        path = $full
        migrated = $migrated
        alreadyProtected = $alreadyProtected
        recursiveMutation = $false
        ownerChanged = ($beforeSnapshot.ownerSid -ne $afterSnapshot.ownerSid)
        recordedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        runningUserSid = $currentSid.Value
        validatorExitCode = $validation.exitCode
        before = $beforeSnapshot
        after = $afterSnapshot
    }
    $json = $audit | ConvertTo-Json -Depth 8
    if ($AuditOutputPath) {
        $auditDir = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($AuditOutputPath))
        if ($auditDir -and -not [IO.Directory]::Exists($auditDir)) {
            [void][IO.Directory]::CreateDirectory($auditDir)
        }
        [IO.File]::WriteAllText([IO.Path]::GetFullPath($AuditOutputPath), $json + "`n", [System.Text.UTF8Encoding]::new($false))
    }
    Write-Output $json
    exit 0
} catch {
    $errAudit = [ordered]@{
        ok = $false
        path = $LiteralPath
        migrated = $false
        error = $_.Exception.Message
        recordedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
    }
    if ($AuditOutputPath) {
        try {
            $auditDir = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($AuditOutputPath))
            if ($auditDir -and -not [IO.Directory]::Exists($auditDir)) {
                [void][IO.Directory]::CreateDirectory($auditDir)
            }
            [IO.File]::WriteAllText([IO.Path]::GetFullPath($AuditOutputPath), ($errAudit | ConvertTo-Json -Depth 4) + "`n", [System.Text.UTF8Encoding]::new($false))
        } catch {}
    }
    [Console]::Error.WriteLine(($errAudit | ConvertTo-Json -Depth 4))
    exit 1
}
