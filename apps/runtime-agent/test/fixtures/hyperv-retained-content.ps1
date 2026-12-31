$ErrorActionPreference = 'Stop'
$hitchletProgram = Join-Path $PSScriptRoot '../../src/drivers/hyperv-retained-content.ps1'
. $hitchletProgram -DefineOnly
if (!$IsWindows) {
    function New-ContentDirectory([string]$path) { [IO.Directory]::CreateDirectory($path) | Out-Null }
}

function Confirm($condition, [string]$reason) { if (!$condition) { throw $reason } }
function Reject([scriptblock]$work, [string]$reason) {
    try { & $work | Out-Null } catch { if ($_.ToString().Contains($reason)) { return }; throw }
    throw "Expected $reason"
}
function Read-VhdxDataWriteGuid([string]$path) { $script:guids[$path] }
function Get-VHD($Path) {
    if ($Path -eq $script:basePath) { return @{ VhdFormat = 'VHDX'; VhdType = 'Dynamic' } }
    if ($Path -ne $script:childPath) { throw 'unexpected VHD path' }
    @{ VhdFormat = 'VHDX'; VhdType = 'Differencing'; ParentPath = $script:basePath; Attached = $script:attached; DiskNumber = 8 }
}
function Test-VHD($Path) { $Path -eq $script:childPath }
function Mount-VHD($Path, [switch]$NoDriveLetter, [switch]$ReadOnly, [switch]$Passthru) {
    Confirm ($Path -eq $script:childPath -and $NoDriveLetter -and $ReadOnly -and $Passthru) 'unexpected mount permission or disk'
    $script:mountedCount++
    $script:attached = $true
    @{ Path = $Path }
}
function Dismount-VHD($Path) {
    Confirm ($Path -eq $script:childPath -and $script:attached) 'unexpected dismount'
    $script:attached = $false
    $script:unloadedCount++
}
function Get-Disk {
    [CmdletBinding()] param([Parameter(ValueFromPipeline)]$InputObject, $Number)
    process {
        Confirm ($InputObject.Path -eq $script:childPath -or $Number -eq 8) 'unexpected disk lookup'
        @{ Number=8; PartitionStyle='GPT'; IsReadOnly=$true; IsBoot=$false; IsSystem=$false; IsOffline=$false; Guid=$script:diskId }
    }
}
function Get-Partition($DiskNumber, $PartitionNumber) {
    Confirm ($DiskNumber -eq 8) 'unexpected partition disk'
    [pscustomobject]@{ PartitionNumber=2; Guid=$script:partitionId; GptType='ebd0a0a2-b9e5-4433-87c0-68b6b72699c7'; AccessPaths=@($script:volumePath, $script:accessPath) }
    if ($script:extraPartition -and !$PartitionNumber) {
        [pscustomobject]@{ PartitionNumber=3; Guid=[guid]::NewGuid(); GptType='ebd0a0a2-b9e5-4433-87c0-68b6b72699c7'; AccessPaths=@() }
    }
}
function Get-Volume {
    [CmdletBinding()] param([Parameter(ValueFromPipeline)]$InputObject)
    process {
        Confirm ($InputObject.Guid -eq $script:partitionId) 'unexpected volume'
        @{ FileSystem = $script:fileSystem }
    }
}
function Add-PartitionAccessPath($InputObject, $AccessPath) {
    Confirm ($InputObject.Guid -eq $script:partitionId -and $script:attached) 'unexpected mount directory binding'
    $script:accessPath = $AccessPath
    $mount = $AccessPath.TrimEnd('\')
    $leaf = Join-Path $mount 'documents'
    [IO.Directory]::CreateDirectory($leaf) | Out-Null
    [IO.File]::WriteAllText((Join-Path $leaf '-example.txt'), 'verified retained content')
    if (!$IsWindows) {
        New-Item -Path (Join-Path $leaf 'outside') -ItemType SymbolicLink -Target $script:outside | Out-Null
    }
}
function Remove-PartitionAccessPath($InputObject, $AccessPath) {
    Confirm ($InputObject.Guid -eq $script:partitionId -and $AccessPath -eq $script:accessPath) 'unexpected unload directory binding'
    Remove-Item -LiteralPath (Join-Path $AccessPath.TrimEnd('\') 'documents') -Recurse -Force
    $script:accessPath = $null
}

$tempRoot = [IO.Path]::GetTempPath()
if (!$IsWindows) { $tempRoot = (& realpath $tempRoot).Trim() }
$root = Join-Path $tempRoot ('hitchlet-read-fixture-' + [guid]::NewGuid())
[IO.Directory]::CreateDirectory($root) | Out-Null
try {
    $script:outside = Join-Path $root 'outside'
    [IO.Directory]::CreateDirectory($script:outside) | Out-Null
    [IO.File]::WriteAllText((Join-Path $script:outside 'private.txt'), 'outside the volume')
    $script:basePath = Join-Path $root 'base.vhdx'
    $script:childPath = Join-Path $root 'child.vhdx'
    $script:guids = @{}
    $layers = @(foreach ($path in $script:basePath, $script:childPath) {
        [IO.File]::WriteAllText($path, 'sealed fixture: ' + $path)
        (Get-Item -LiteralPath $path).IsReadOnly = $true
        $script:guids[$path] = [guid]::NewGuid().ToString()
        @{ path=$path; digest=Get-CheckoutDigest $path; dataWriteGuid=$script:guids[$path] }
    })
    $script:diskId = [guid]::NewGuid()
    $script:partitionId = [guid]::NewGuid()
    $script:mountedCount = $script:unloadedCount = 0
    $script:attached = $script:extraPartition = $false
    $script:accessPath = $null
    $script:fileSystem = 'NTFS'
    $script:volumePath = '\\?\Volume{' + [guid]::NewGuid().ToString() + '}\'
    $request = @{
        binding='a' * 64; stateDirectory=$root; path=$script:childPath; layers=$layers
        workspace=@{diskId=$script:diskId; partitionId=$script:partitionId}
    }
    $request.archive = $true
    $pinned = Invoke-HyperVContentMount $request {} | ConvertFrom-Json
    Confirm ($pinned.kind -eq 'pinned' -and $pinned.sizes.Count -eq 2 -and !$script:mountedCount) 'archive mounted a volume'
    $request.archive = $false
    $result = Invoke-HyperVContentMount $request {
        $mount = $script:accessPath.TrimEnd('\')
        $job = Split-Path -Parent $mount
        $index = Join-Path $job 'entries'
        $listed = [IO.File]::ReadAllText($index).Split([char]0, [StringSplitOptions]::RemoveEmptyEntries)
        Confirm ($listed.Count -eq 2 -and './documents/-example.txt' -in $listed) 'unsafe reparse traversal or missing literal entry'
        $archive = Join-Path $root 'fixture.tar'
        & tar -c -f $archive --format pax --no-recursion --no-acls --no-xattrs --null -C $mount -T $index
        Confirm ($LASTEXITCODE -eq 0) 'could not archive explicit validated entries'
        $names = @(& tar -tf $archive)
        Confirm ($LASTEXITCODE -eq 0 -and $names.Count -eq 2 -and $names -notmatch 'outside|private') 'archive escaped volume'
        $content = & tar -xOf $archive './documents/-example.txt'
        Confirm ($LASTEXITCODE -eq 0 -and $content -eq 'verified retained content') 'fixture content changed'
    }
    Confirm (($result | ConvertFrom-Json).kind -eq 'mounted' -and !$script:attached -and !$script:accessPath) 'read-only mount did not close'

    $script:fileSystem = 'RAW'
    $unsupported = Invoke-HyperVContentMount $request | ConvertFrom-Json
    Confirm ($unsupported.kind -eq 'unsupported' -and !$script:attached) 'unsupported filesystem stayed attached'
    $script:fileSystem = 'NTFS'
    $script:extraPartition = $true
    $ambiguous = Invoke-HyperVContentMount $request | ConvertFrom-Json
    Confirm ($ambiguous.kind -eq 'unsupported' -and !$script:attached) 'ambiguous partition stayed attached'
    $script:extraPartition = $false

    Reject { Invoke-HyperVContentMount $request { throw 'cancelled fixture' } } 'cancelled fixture'
    Confirm (!$script:attached -and !$script:accessPath -and $script:mountedCount -eq 4 -and $script:unloadedCount -eq 4) 'cancellation leaked an attachment'
    $script:attached = $true
    Reject { Invoke-HyperVContentMount $request {} } 'disk_already_attached'
    Confirm ($script:attached -and $script:unloadedCount -eq 4) 'unowned attachment was altered'
    $script:attached = $false

    $layers[1].digest = 'sha256:' + ('b' * 64)
    Reject { Invoke-HyperVContentMount $request {} } 'vhdx_chain_changed'
    Confirm ($script:mountedCount -eq 4) 'changed layer was mounted'
    $layers[1].digest = Get-CheckoutDigest $script:childPath
    $request.query = @{kind='directory';path='documents';limit=1}
    $scopedDirectory = Invoke-HyperVContentMount $request {
        $mount = $script:accessPath.TrimEnd('\')
        Confirm (![IO.File]::Exists((Join-Path (Split-Path -Parent $mount) 'entries'))) 'scoped directory recursively indexed volume'
    } | ConvertFrom-Json
    Confirm ($scopedDirectory.kind -eq 'scoped' -and $scopedDirectory.metadata.items.Count -eq 1 -and $scopedDirectory.metadata.items[0].name -eq '-example.txt' -and !$script:attached) 'native directory metadata wrong'
    $request.query = @{kind='file';path='documents/-example.txt';range=@{start=9;endInclusive=16}}
    $scopedFile = Invoke-HyperVContentMount $request {
        $mount = $script:accessPath.TrimEnd('\')
        Confirm (![IO.File]::Exists((Join-Path (Split-Path -Parent $mount) 'entries'))) 'scoped file recursively indexed volume'
        $file = [IO.File]::OpenRead((Join-Path $mount 'documents/-example.txt'))
        try{
            $null=$file.Seek(9,[IO.SeekOrigin]::Begin)
            $bytes=[byte[]]::new(8)
            Confirm ($file.Read($bytes,0,8) -eq 8 -and [Text.Encoding]::UTF8.GetString($bytes) -eq 'retained') 'native offset mismatch'
        }finally{$file.Dispose()}
    } | ConvertFrom-Json
    Confirm ($scopedFile.kind -eq 'scoped' -and $scopedFile.metadata.metadata.contentLength -eq 8 -and !$script:attached) 'native file range metadata wrong'
    $request.query = @{kind='file';path='documents/-example.txt';range=@{start=1000}}
    $badRange = Invoke-HyperVContentMount $request | ConvertFrom-Json
    Confirm ($badRange.status -eq 416 -and !$script:attached) 'bad range did not settle readonly mount'
    if (!$IsWindows) {
        $request.query = @{kind='file';path='documents/outside/private.txt'}
        $escaped = Invoke-HyperVContentMount $request | ConvertFrom-Json
        Confirm ($escaped.status -eq 404 -and !$script:attached) 'guest reparse escaped'
    }
    $request.query = @{kind='file';path='documents/-example.txt:secret'}
    $ads = Invoke-HyperVContentMount $request | ConvertFrom-Json
    Confirm ($ads.status -eq 404 -and !$script:attached) 'alternate stream escaped'
    $request.Remove('query')
    function Set-VHD($Path,$ParentPath,[switch]$IgnoreIdMismatch) {
        Confirm (!$IgnoreIdMismatch -and $Path -eq $script:childPath -and $ParentPath -eq $script:basePath) 'unsafe parent repair'
        $script:linked = $true
    }
    function Test-VHD($Path) { $Path -eq $script:basePath -or $script:linked }
    # The native relink worker now requires the exact durable stage-owner
    # guard. Exercise that real contract rather than bypass it in the fixture.
    $marker = Join-Path $root 'registry-owner.json'
    $guard = @{ path=$marker; binding='fixture-stage-binding'; evidenceId=[guid]::NewGuid().ToString(); relinkId=[guid]::NewGuid().ToString(); ids=@('base-file-id','child-file-id') }
    @{ binding=$guard.binding; evidenceId=$guard.evidenceId; relinkId=$guard.relinkId; ids=$guard.ids } | ConvertTo-Json -Compress | Set-Content -LiteralPath $marker -Encoding utf8
    $stageLayers = @(foreach ($layer in $layers) { @{path=$layer.path; digest=$layer.digest; dataWriteGuid=$layer.dataWriteGuid; sizeBytes=(Get-Item -LiteralPath $layer.path).Length} })
    $restore = @{ layers=$stageLayers; relink=$true; guard=$guard }
    $badGuard = $guard.Clone(); $badGuard.evidenceId = [guid]::NewGuid().ToString()
    Reject { Restore-HyperVRegistryChain @{layers=$stageLayers;relink=$true;guard=$badGuard} } 'registry_owner_changed'
    Confirm (!$script:linked) 'wrong relink owner mutated original parent'
    $restored = Restore-HyperVRegistryChain $restore | ConvertFrom-Json
    Confirm ($script:linked -and $restored.layers.Count -eq 2) 'missing physical relink'
    $restore.relink = $false
    $script:linked = $false
    Reject { Restore-HyperVRegistryChain $restore } 'registry_link_invalid'
    $stageLayers[0].dataWriteGuid = [guid]::NewGuid().ToString()
    Reject { Restore-HyperVRegistryChain $restore } 'registry_source_changed'
    'retained content fixture verified'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
