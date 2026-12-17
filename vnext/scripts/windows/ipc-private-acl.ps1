param(
    [Parameter(Mandatory=$true)][string]$LiteralPath,
    [Parameter(Mandatory=$true)][ValidateSet('Directory','File')][string]$Kind,
    [switch]$Create,
    [switch]$AllowTrustedInherited,
    [switch]$CheckParentOnly
)
$ErrorActionPreference = 'Stop'
try {
    if ($Create -and $CheckParentOnly) { throw 'Cannot combine -Create and -CheckParentOnly.' }
    $full = [IO.Path]::GetFullPath($LiteralPath)
    if ($full -notmatch '^[A-Za-z]:\\') { throw 'IPC requires a local drive path.' }
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
    # No reparse points anywhere on the credential path (pure .NET to avoid slow PS 5.1 module imports).
    $ancestor = $full
    while ($ancestor) {
        try {
            $attrs = [IO.File]::GetAttributes($ancestor)
            if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw 'Reparse point on IPC path.'
            }
        } catch {
            $inner = if ($_.Exception.InnerException) { $_.Exception.InnerException } else { $_.Exception }
            if (-not ($inner -is [System.IO.FileNotFoundException] -or $inner -is [System.IO.DirectoryNotFoundException])) {
                throw
            }
        }
        $next = [IO.Path]::GetDirectoryName($ancestor)
        if (-not $next -or $next -eq $ancestor) { break }
        $ancestor = $next
    }
    # An ordinary different user must not be able to replace a private directory through its parent.
    $parent = [IO.Path]::GetDirectoryName($full)
    if ($CheckParentOnly) {
        if ($Kind -ne 'Directory') { throw 'CheckParentOnly requires Directory kind.' }
        if ([IO.Directory]::Exists($full) -or [IO.File]::Exists($full)) { throw 'Target path already exists.' }
        while ($parent -and -not [IO.Directory]::Exists($parent)) {
            $parent = [IO.Path]::GetDirectoryName($parent)
        }
    }
    if (-not $parent -or -not [IO.Directory]::Exists($parent)) { throw 'IPC parent does not exist.' }
    $parentAcl = [IO.Directory]::GetAccessControl($parent)
    if ($trusted -notcontains $parentAcl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value) { throw 'Untrusted IPC parent owner.' }
    $danger = [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
              [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor
              [System.Security.AccessControl.FileSystemRights]::TakeOwnership
    foreach ($rule in $parentAcl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value -and
            ($rule.FileSystemRights -band $danger) -ne 0 -and
            ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) {
            throw 'Untrusted IPC parent replacement permission.'
        }
    }
    if ($CheckParentOnly) { exit 0 }
    if ($Create -and -not [IO.Directory]::Exists($full) -and -not [IO.File]::Exists($full)) {
        if ($Kind -ne 'Directory') { throw 'Only directories may be created here.' }
        $security = [System.Security.AccessControl.DirectorySecurity]::new()
        $security.SetOwner($sid)
        $security.SetAccessRuleProtection($true,$false)
        $uniqueTrusted = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($value in $trusted) { [void]$uniqueTrusted.Add($value) }
        foreach ($value in $uniqueTrusted) {
            $identity = [System.Security.Principal.SecurityIdentifier]::new($value)
            $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
            $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity,[System.Security.AccessControl.FileSystemRights]::FullControl,$inherit,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)
            $security.AddAccessRule($rule)
        }
        [void][IO.Directory]::CreateDirectory($full,$security)
    }
    $targetAttrs = [IO.File]::GetAttributes($full)
    $isDir = ($targetAttrs -band [IO.FileAttributes]::Directory) -ne 0
    if (($targetAttrs -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or ($Kind -eq 'Directory') -ne $isDir) { throw 'Unexpected IPC object type.' }
    $acl = if ($Kind -eq 'Directory') { [IO.Directory]::GetAccessControl($full) } else { [IO.File]::GetAccessControl($full) }
    if ($trusted -notcontains $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value) { throw 'Untrusted IPC owner.' }
    if ($Kind -eq 'Directory' -and -not $AllowTrustedInherited -and -not $acl.AreAccessRulesProtected) { throw 'IPC directory DACL must be protected from inheritance.' }
    $userFull = $false
    foreach ($rule in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow') {
            if ($trusted -notcontains $rule.IdentityReference.Value) { throw 'Untrusted IPC DACL entry.' }
            if ($rule.IdentityReference.Value -eq $sid.Value -and
                ($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq [System.Security.AccessControl.FileSystemRights]::FullControl -and
                ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0) { $userFull = $true }
        } elseif ($rule.IdentityReference.Value -eq $sid.Value) { throw 'Unexpected deny rule for current user.' }
    }
    if (-not $userFull) { throw 'Current user full access not verified.' }
    exit 0
} catch {
    # Do not reveal control file contents or credentials.
    [Console]::Error.WriteLine('IPC ACL validation failed: ' + $_.Exception.Message)
    exit 1
}
