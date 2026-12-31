# Opens one authenticated, sealed VHDX for host-only reads. stdin lifetime owns the mount.
param([object]$Request, [scriptblock]$Hold, [switch]$DefineOnly)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$cancel = $null
if ($null -eq $Request -and !$DefineOnly) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false))
    $Request = $reader.ReadLine() | ConvertFrom-Json
    $cancel = $reader.ReadLineAsync()
}
function Assert-ContentActive {
    if ($cancel -and $cancel.IsCompleted) { throw [OperationCanceledException]::new() }
}
function Full([string]$path) { [IO.Path]::GetFullPath($path).TrimEnd('\') }
function Assert-NoReparse([string]$path) {
    for ($item = $path; $item; $item = Split-Path -Parent $item) {
        if ((Get-Item -LiteralPath $item -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'hyperv_content_reparse'
        }
    }
}
. ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-checkout.ps1'))))

function New-ContentDirectory([string]$path) {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if (![IO.Directory]::Exists($path)) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.SetOwner($sid)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($path), $acl)
    }
    Assert-NoReparse $path
    $current = Get-Acl -LiteralPath $path
    $rules = @($current.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (!$current.AreAccessRulesProtected -or $current.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid -or
        $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
        $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') {
        throw 'hyperv_content_directory_not_private'
    }
}

function Read-ContentDigest([IO.FileStream]$file) {
    $hash = [Security.Cryptography.IncrementalHash]::CreateHash([Security.Cryptography.HashAlgorithmName]::SHA256)
    $bytes = [byte[]]::new(1MB)
    try {
        while ($size = $file.Read($bytes, 0, $bytes.Length)) {
            Assert-ContentActive
            $hash.AppendData($bytes, 0, $size)
        }
        return 'sha256:' + [Convert]::ToHexString($hash.GetHashAndReset()).ToLowerInvariant()
    } finally { $hash.Dispose() }
}

function Write-ContentIndex([string]$root, [string]$index) {
    # Explicit NUL-terminated entries keep bsdtar from recursing through a guest reparse point.
    $out = [IO.StreamWriter]::new([IO.File]::Open($index, 'CreateNew', 'Write', 'None'), [Text.UTF8Encoding]::new($false, $true))
    try {
        $pending = [Collections.Generic.Stack[object]]::new()
        $pending.Push([Tuple]::Create($root, '.'))
        while ($pending.Count) {
            $entry = $pending.Pop()
            foreach ($path in [IO.Directory]::EnumerateFileSystemEntries($entry.Item1)) {
                Assert-ContentActive
                $attributes = [IO.File]::GetAttributes($path)
                if ($attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
                $name = [IO.Path]::GetFileName($path)
                if ($name -match '[<>:"|?*\\/\x00-\x1f]|[ .]$|^(CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:[ .]|$)') {
                    throw 'hyperv_content_entry_name_unsupported'
                }
                $relative = $entry.Item2 + '/' + $name
                $out.Write($relative)
                $out.Write([char]0)
                if ($attributes -band [IO.FileAttributes]::Directory) {
                    $pending.Push([Tuple]::Create($path, $relative))
                }
            }
        }
    } finally { $out.Dispose() }
}

# Native scoped read metadata on the already verified read-only NTFS mount.
# The root itself is the trusted volume access path; no descendant reparse is followed.
function Test-ScopedContentName([string]$name) {
    return $name.Length -gt 0 -and $name.Length -le 255 -and $name -notin '.', '..' -and
        $name -notmatch '[<>:"|?*\\/\x00-\x1f\x7f]|[ .]$|^(CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:[ .]|$)'
}
function Get-HyperVScopedContent([string]$root, $query) {
    if ($query.kind -notin 'directory','file') { throw 'hyperv_content_scope_invalid' }
    $path = $root
    if ($query.path) {
        foreach ($part in $query.path.Split('/')) {
            Assert-ContentActive
            if (!(Test-ScopedContentName $part)) { return @{kind='read-error';status=404} }
            $path = Join-Path $path $part
            $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
            if (!$item -or $item.Name -cne $part -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                return @{kind='read-error';status=404}
            }
        }
    }
    if ($query.kind -eq 'directory') {
        if (![IO.Directory]::Exists($path)) { return @{kind='read-error';status=404} }
        $limit = if ($null -eq $query.limit) { 100 } else { [int]$query.limit }
        if ($limit -lt 1 -or $limit -gt 200) { throw 'hyperv_content_scope_invalid' }
        $cursor = ''
        if ($query.cursor) {
            $encoded = $query.cursor.Replace('-','+').Replace('_','/')
            $encoded += '=' * ((4-$encoded.Length%4)%4)
            $cursor = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
        }
        $items = [Collections.Generic.SortedDictionary[string,object]]::new([StringComparer]::Ordinal)
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($path)) {
            Assert-ContentActive
            $name = [IO.Path]::GetFileName($entry)
            if (!(Test-ScopedContentName $name) -or [StringComparer]::Ordinal.Compare($name,$cursor) -le 0) { continue }
            $info = Get-Item -LiteralPath $entry -Force
            if ($info.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
            if ($info.Attributes -band [IO.FileAttributes]::Directory) { $items.Add($name,@{kind='directory';name=$name}) }
            elseif ($info -is [IO.FileInfo]) {
                if ($info.Length -gt 9007199254740991) { throw 'hyperv_content_size_overflow' }
                $items.Add($name,@{kind='file';name=$name;sizeBytes=$info.Length})
            }
            if ($items.Count -gt $limit+1) { $null = $items.Remove(($items.Keys | Select-Object -Last 1)) }
        }
        $next = $null
        if ($items.Count -gt $limit) {
            $null = $items.Remove(($items.Keys | Select-Object -Last 1))
            $next = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($items.Keys | Select-Object -Last 1))).TrimEnd('=').Replace('+','-').Replace('/','_')
        }
        return @{kind='scoped';root=$root;metadata=@{kind='directory';items=@($items.Values);nextCursor=$next}}
    }
    if (!$query.path -or ![IO.File]::Exists($path)) { return @{kind='read-error';status=404} }
    $size = [IO.FileInfo]::new($path).Length
    if ($size -gt 9007199254740991) { throw 'hyperv_content_size_overflow' }
    $start = [long]0; $end = [long]($size-1)
    if ($query.range) {
        if ($null -ne $query.range.suffixLength) { $start = [Math]::Max([long]0,$size-[long]$query.range.suffixLength) }
        else {
            $start = [long]$query.range.start
            if ($null -ne $query.range.endInclusive) { $end = [Math]::Min($end,[long]$query.range.endInclusive) }
        }
        if ($size -eq 0 -or $start -lt 0 -or $start -ge $size -or $end -lt $start) { return @{kind='read-error';status=416;size=$size} }
    }
    $metadata = @{fileName=[IO.Path]::GetFileName($path);contentType='application/octet-stream';acceptRanges=$true;contentLength=($end-$start+1)}
    if ($query.range) { $metadata.contentRange=@{start=$start;endInclusive=$end;totalBytes=$size} }
    return @{kind='scoped';root=$root;metadata=@{kind='file';metadata=$metadata}}
}

function Get-PrivateContentPartition($disk, $workspace) {
    if ($disk.IsBoot -or $disk.IsSystem -or !$disk.IsReadOnly -or $disk.PartitionStyle -ne 'GPT') { return }
    $partitions = @(Get-Partition -DiskNumber $disk.Number | Where-Object {
        $_.GptType -and [guid]$_.GptType -eq [guid]'ebd0a0a2-b9e5-4433-87c0-68b6b72699c7'
    })
    if ($partitions.Count -ne 1) { return }
    $partition = $partitions[0]
    if ($workspace -and ([guid]$disk.Guid -ne [guid]$workspace.diskId -or
        [guid]$partition.Guid -ne [guid]$workspace.partitionId)) {
        throw 'hyperv_content_workspace_identity_changed'
    }
    if (@($partition.AccessPaths | Where-Object {
        $_ -and $_ -notmatch '^\\\\\?\\Volume\{[0-9a-f-]{36}\}\\$'
    }).Count) { throw 'hyperv_content_not_private' }
    $volume = @($partition | Get-Volume)
    if ($volume.Count -ne 1 -or $volume[0].FileSystem -ne 'NTFS') { return }
    return $partition
}
function Remove-ContentAttachment([string]$diskPath, [string]$accessPath, [bool]$ownedAttempt) {
    $vhd = Get-VHD -Path $diskPath
    if (!$vhd.Attached) { return }
    if ($null -eq $vhd.DiskNumber) { throw 'hyperv_content_not_a_host_attachment' }
    $disk = Get-Disk -Number $vhd.DiskNumber
    if ($disk.IsSystem -or $disk.IsBoot -or (!$ownedAttempt -and !$disk.IsReadOnly)) { throw 'hyperv_content_attachment_changed' }
    try {
        if (!$disk.IsOffline) {
            foreach ($partition in @(Get-Partition -DiskNumber $disk.Number | Where-Object { $accessPath -in $_.AccessPaths })) {
                Remove-PartitionAccessPath -InputObject $partition -AccessPath $accessPath
            }
        }
    } finally {
        Dismount-VHD -Path $diskPath
        if ((Get-VHD -Path $diskPath).Attached) { throw 'hyperv_content_unload_unconfirmed' }
    }
}

function Clear-ContentMount([string]$mount, [string]$index, [string]$owner) {
    try { [IO.Directory]::Delete($mount) } catch [IO.DirectoryNotFoundException] {}
    [IO.File]::Delete($index)
    [IO.File]::Delete($owner)
}

function Invoke-HyperVContentMount($Request, [scriptblock]$Hold) {
    $path = Full $Request.path
    if ($Request.binding -cnotmatch '^[a-f0-9]{64}$' -or @($Request.layers).Count -lt 2 -or
        (Full $Request.layers[-1].path) -ine $path) { throw 'hyperv_content_request_invalid' }
    $parent = $null
    $sealedHandles = [Collections.Generic.List[IO.FileStream]]::new()
    try {
        foreach ($layer in $Request.layers) {
            Assert-ContentActive
            $layerPath = Full $layer.path
            Assert-NoReparse $layerPath
            $file = [IO.File]::Open($layerPath, 'Open', 'Read', 'Read')
            $sealedHandles.Add($file)
            Assert-CheckoutVhdx $layerPath $parent
            if (!(Get-Item -LiteralPath $layerPath -Force).IsReadOnly -or
                (Read-VhdxDataWriteGuid $layerPath) -ine $layer.dataWriteGuid -or
                (Read-ContentDigest $file) -cne $layer.digest) {
                throw 'hyperv_content_vhdx_chain_changed'
            }
            $parent = $layerPath
        }
        if (!(Test-VHD -Path $path)) { throw 'hyperv_content_vhdx_chain_invalid' }
        Assert-ContentActive
        # Archive pins the exact validated file handles without attaching any volume.
        if ($Request.archive -eq $true) {
            @{ kind = 'pinned'; sizes = @($sealedHandles | ForEach-Object { $_.Length }) } | ConvertTo-Json -Compress
            if ($Hold) { & $Hold } else { $null = $cancel.GetAwaiter().GetResult() }
            return
        }
        $stateParent = Full $Request.stateDirectory
        Assert-NoReparse $stateParent
        $state = Join-Path $stateParent ('content-'+$Request.binding)
        New-ContentDirectory $state
        $mount = Join-Path $state 'volume'
        $accessPath = $mount + '\'
        $index = Join-Path $state 'entries'
        $owner = Join-Path $state 'owner'
        $lock = Join-Path $state 'lock'
        if ([IO.File]::Exists($lock)) { Assert-NoReparse $lock }
        $held = [IO.File]::Open($lock, 'OpenOrCreate', 'ReadWrite', 'None')
        try {
            $marker = $Request.binding + ':' + $path
            if ([IO.File]::Exists($owner)) {
                Assert-NoReparse $owner
                if ([IO.File]::ReadAllText($owner) -cne $marker) { throw 'hyperv_content_mount_owner_changed' }
                Remove-ContentAttachment $path $accessPath $false
                Clear-ContentMount $mount $index $owner
            }
            if ((Get-VHD -Path $path).Attached) { throw 'hyperv_content_disk_already_attached' }
            [IO.File]::WriteAllText($owner, $marker)
            try {
                [IO.Directory]::CreateDirectory($mount) | Out-Null
                Assert-NoReparse $mount
                $attached = Mount-VHD -Path $path -NoDriveLetter -ReadOnly -Passthru
                $disk = $attached | Get-Disk
                if (!$disk.IsReadOnly -or $disk.IsSystem -or $disk.IsBoot) { throw 'hyperv_content_disk_writable' }
                if ($disk.IsOffline) {
                    Set-Disk -Number $disk.Number -IsOffline $false
                    $disk = Get-Disk -Number $disk.Number
                }
                $partition = Get-PrivateContentPartition $disk $Request.workspace
                if (!$partition) {
                    @{ kind = 'unsupported' } | ConvertTo-Json -Compress
                } else {
                    Assert-ContentActive
                    Add-PartitionAccessPath -InputObject $partition -AccessPath $accessPath
                    $confirmed = Get-Partition -DiskNumber $disk.Number -PartitionNumber $partition.PartitionNumber
                    if ($accessPath -notin $confirmed.AccessPaths -or !(Get-Disk -Number $disk.Number).IsReadOnly) {
                        throw 'hyperv_content_mount_unconfirmed'
                    }
                    if ($Request.query) {
                        $scoped = Get-HyperVScopedContent $mount $Request.query
                        $scoped | ConvertTo-Json -Compress -Depth 8
                        if ($scoped.kind -eq 'scoped') {
                            if ($Hold) { & $Hold } else { $null = $cancel.GetAwaiter().GetResult() }
                        }
                    } else {
                        Write-ContentIndex $mount $index
                        @{ kind = 'mounted'; root = $mount; index = $index } | ConvertTo-Json -Compress
                        if ($Hold) { & $Hold } else { $null = $cancel.GetAwaiter().GetResult() }
                    }
                }
            } finally {
                Remove-ContentAttachment $path $accessPath $true
                Clear-ContentMount $mount $index $owner
            }
        } finally { $held.Dispose() }
    } finally {
        foreach ($handle in $sealedHandles) { $handle.Dispose() }
    }
}

# Only the private stage adapter constructs these paths. Never allow a parent
# ID override. Hyper-V must verify the embedded parent linkage itself.
function Restore-HyperVRegistryChain($Request) {
    $parent = $null
    $owner = $null
    $handles = [Collections.Generic.List[IO.FileStream]]::new()
    try {
        if ($Request.relink) {
            $guard = $Request.guard
            $marker = Full $guard.path
            Assert-NoReparse $marker
            # A surviving worker cannot race a reset or another relink. The
            # provider cannot replace this marker while native work holds it.
            $owner = [IO.File]::Open($marker, 'Open', 'Read', 'None')
            $reader = [IO.StreamReader]::new($owner, [Text.Encoding]::UTF8, $true, 4096, $true)
            try { $state = $reader.ReadToEnd() | ConvertFrom-Json }
            finally { $reader.Dispose() }
            if ($state.binding -cne $guard.binding -or $state.evidenceId -cne $guard.evidenceId -or
                $state.relinkId -cne $guard.relinkId -or $state.layers -or $state.resetting -or
                @($state.ids).Count -ne @($Request.layers).Count -or
                @($state.ids).Count -ne @($guard.ids).Count) { throw 'hyperv_registry_owner_changed' }
            for ($index = 0; $index -lt @($state.ids).Count; $index++) {
                if ($state.ids[$index] -cne $guard.ids[$index]) { throw 'hyperv_registry_owner_changed' }
            }
        }
        $result = @(foreach ($layer in $Request.layers) {
            $path = Full $layer.path
            Assert-NoReparse $path
            if ((Get-Item -LiteralPath $path -Force).Length -ne $layer.sizeBytes -or
                (Read-VhdxDataWriteGuid $path) -ine $layer.dataWriteGuid -or
                (Get-CheckoutDigest $path) -cne $layer.digest) { throw 'hyperv_registry_source_changed' }
            if ($Request.relink) {
                if ($parent) {
                    (Get-Item -LiteralPath $path -Force).IsReadOnly = $false
                    Set-VHD -Path $path -ParentPath $parent -ErrorAction Stop | Out-Null
                    $changed = [IO.File]::Open($path, 'Open', 'ReadWrite', 'Read')
                    try { $changed.Flush($true) } finally { $changed.Dispose() }
                }
                (Get-Item -LiteralPath $path -Force).IsReadOnly = $true
            }
            $file = [IO.File]::Open($path, 'Open', 'Read', 'Read')
            $handles.Add($file)
            Assert-CheckoutVhdx $path $parent
            if (!(Get-Item -LiteralPath $path -Force).IsReadOnly -or
                (Read-VhdxDataWriteGuid $path) -ine $layer.dataWriteGuid -or
                !(Test-VHD -Path $path -ErrorAction Stop)) { throw 'hyperv_registry_link_invalid' }
            $digest = Read-ContentDigest $file
            if ((!$parent -or !$Request.relink) -and $digest -cne $layer.digest) { throw 'hyperv_registry_digest_changed' }
            @{path=$path; digest=$digest; dataWriteGuid=$layer.dataWriteGuid; sizeBytes=$file.Length}
            $parent = $path
        })
        if ($result.Count -lt 2) { throw 'hyperv_registry_missing_chain' }
        if ($Request.workspace) {
            $null = Read-StoppedCheckoutWorkspaceIdentity $parent $Request.workspace
        }
        @{layers=$result} | ConvertTo-Json -Depth 5 -Compress
    } finally {
        foreach ($handle in $handles) { $handle.Dispose() }
        if ($owner) { $owner.Dispose() }
    }
}
if (!$DefineOnly) {
    if ($Request.registryStage -eq $true) { $cancel = $null; Restore-HyperVRegistryChain $Request }
    else { Invoke-HyperVContentMount $Request $Hold }
}
