$ErrorActionPreference = 'Stop'
$hitchletProgram = Join-Path $PSScriptRoot '../../src/drivers/hyperv-checkout.ps1'
. $hitchletProgram

function Assert-NoReparse([string]$path) {}
function Full([string]$path) {
    # Map the approved Windows source to a physical fixture while keeping other drive paths distinct.
    if ($script:approvedSource -and $path -ieq $script:approvedSource) { return $script:basePath }
    [IO.Path]::GetFullPath($path)
}
function Inside([string]$root, [string]$path) {
    (Full $path).StartsWith((Full $root) + [IO.Path]::DirectorySeparatorChar)
}
function Confirm($condition, [string]$reason) { if (!$condition) { throw $reason } }
function Reject([scriptblock]$check, [string]$reason) {
    try { & $check } catch { if ($_.ToString().Contains($reason)) { return }; throw }
    throw "Expected $reason"
}
function Write-VhdxHeader($bytes, $offset, [uint64]$sequence, [guid]$data, [bool]$valid) {
    $header = [byte[]]::new(4096)
    [Text.Encoding]::ASCII.GetBytes('head').CopyTo($header, 0)
    [BitConverter]::GetBytes($sequence).CopyTo($header, 8)
    $data.ToByteArray().CopyTo($header, 32)
    $header[66] = 1
    $crc = [uint32]::MaxValue
    $polynomial = [Convert]::ToUInt32('82f63b78', 16)
    foreach ($value in $header) {
        $crc = $crc -bxor $value
        for ($index = 0; $index -lt 8; $index++) {
            $crc = if ($crc -band 1) { ($crc -shr 1) -bxor $polynomial } else { $crc -shr 1 }
        }
    }
    if ($valid) { [BitConverter]::GetBytes([uint32](-bnot $crc)).CopyTo($header, 4) }
    $header.CopyTo($bytes, $offset)
}
function Get-VMHardDiskDrive {
    param($VM)
    if ($script:copyVmId -and $VM.Id -eq $script:copyVmId) {
        return [pscustomobject]@{ Path=$script:projectedPath; ControllerNumber=0; ControllerType='SCSI'; ControllerLocation=0 }
    }
    $script:drives
}
function Get-VM { $script:registeredVm }
function Get-CimInstance {
    param($Namespace, $ClassName, $Filter)
    Confirm ($Namespace -ceq 'root/virtualization/v2' -and $ClassName -ceq 'Msvm_VirtualSystemSettingData' -and
        $Filter.Contains($script:registeredVm.Id.ToString()) -and $Filter.Contains('Microsoft:Hyper-V:System:Realized')) 'Unexpected original configuration lookup'
    $script:registeredSettings
}
function Get-VMDvdDrive { param($VM) [pscustomobject]@{ ControllerNumber = 0; ControllerLocation = 1 } }
function Compare-VM {
    param($Path, [switch]$Copy, [switch]$GenerateNewId, $VhdSourcePath, [switch]$Register)
    if ($Copy -and $GenerateNewId -and $VhdSourcePath -and !$Register) {
        $script:copyReports++
        return @{ Path=$Path; VM=@{ Id=$script:copyVmId; Generation=2; State='Off' }; Incompatibilities=@() }
    }
    if (!$Register -or $Copy -or $GenerateNewId -or $VhdSourcePath) { throw 'Expected in-place source inspection' }
    if ($script:registeredVm) { throw 'The virtual machine identifier is already registered' }
    @{ Path=$Path; VM=@{ Id=$script:sourceVmId; Generation=2; State='Off' } }
}
function Get-VHD {
    param($Path)
    if ($Path -ieq $script:basePath) {
        if ($script:unexpectedParent) { return @{ VhdFormat='VHDX'; VhdType='Differencing'; ParentPath=$script:unexpectedParent } }
        return @{ VhdFormat='VHDX'; VhdType='Dynamic'; DiskIdentifier=$script:parentDiskId }
    }
    if ($Path -match '\.hitchlet-checkout-seeds') { return @{ VhdFormat = 'VHDX'; VhdType = 'Dynamic'; Size = 64MB } }
    return @{ VhdFormat = 'VHDX'; VhdType = 'Differencing'; ParentPath = $script:parentPath; Size = 1GB; DiskIdentifier=$script:childDiskId }
}
function New-VHD { param($Path, [switch]$Dynamic, $SizeBytes); [IO.File]::WriteAllBytes($Path, $script:seedBytes); $script:seedCreates++ }
function Mount-VHD {
    param($Path,[switch]$NoDriveLetter,[switch]$Passthru,[switch]$ReadOnly)
    $script:lastMountReadOnly = [bool]$ReadOnly
    [pscustomobject]@{ Path=$Path }
}
function Set-VHD {
    param($Path, [switch]$ResetDiskIdentifier, [switch]$Confirm, [switch]$Force)
    if (!$Force) { throw 'ResetDiskIdentifier still prompts in a noninteractive host without -Force' }
    if ($Path -cne $script:workspaceChild -or !$ResetDiskIdentifier -or $Confirm -or !$PSBoundParameters.ContainsKey('Confirm')) {
        throw 'Workspace reset requires explicit confirmation scope'
    }
    $script:resetCalls++
    $script:childDiskId = [guid]::NewGuid()
}
function Dismount-VHD { param($Path) }
function Get-Disk {
    [CmdletBinding()] param([Parameter(ValueFromPipeline)]$InputObject,$Number)
    process { [pscustomobject]@{ Number=3; Guid=$script:seedDiskId; IsOffline=$false; IsReadOnly=$false; PartitionStyle=$script:partitionStyle } }
}
function Initialize-Disk { param($Number,$PartitionStyle); $script:partitionStyle=$PartitionStyle }
function New-Partition { param($DiskNumber,[switch]$UseMaximumSize,$GptType); $script:partition = [pscustomobject]@{ Guid=$script:seedPartitionId; GptType=$GptType }; $script:partition }
function Get-Partition { param($DiskNumber); $script:partition }
function Format-Volume { param($Partition,$FileSystem,[switch]$Confirm); [pscustomobject]@{ FileSystem=$FileSystem } }
function Test-VHD { param($Path) $script:linkageValid }
function Get-VMAssignableDevice { param($VM) if ($script:dda) { 'attached' } }
function Get-VMGpuPartitionAdapter { param($VM) if ($script:gpuPartition) { 'attached' } }
function Read-Marker {
    $saved = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
    if ($saved.owner -cne $r.owner -or $saved.specHash -cne $r.specHash) { throw 'hyperv_directory_owner_mismatch' }
    return $saved
}
function Get-OwnedVm {
    if ($script:verifyOwnedMarker) { $null = Read-Marker }
    $script:vm
}
function Save-VM { param($VM) $script:saveCalls++; throw 'fixture save failure' }
function Stop-VM {
    param($VM, [switch]$Confirm, [switch]$TurnOff, [switch]$Force)
    if ($TurnOff -or $Force) { throw 'Retention attempted forced power off' }
    $script:shutdownCalls++
    $script:vm.State = 'Off'; $script:vm.MemoryAssigned = 0
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('hitchlet-checkout-' + [guid]::NewGuid())
$null = New-Item -ItemType Directory -Path $root
try {
    $directory = Join-Path $root 'allocation'
    $operationId = [guid]::NewGuid().ToString()
    $slotId = [guid]::NewGuid().ToString()
    $r = @{ checkout = @{ system = @{ slotId = $slotId }; workspaces = @() }; retention = @{ operationId = $operationId; slotIds = @($slotId); retainExecution = $true; guestFlushOperationId = $operationId } }
    $script:drives = @(0) | ForEach-Object { [pscustomobject]@{ ControllerNumber = 0; ControllerType = 'SCSI'; ControllerLocation = $_ } }
    $free = @(Get-FreeCheckoutLocations $null $true)
    Confirm ($free.Count -eq 61 -and $free[0] -eq 2 -and $free[-1] -eq 62) 'Incorrect dynamic SCSI workspace allocation'

    $bytes = [byte[]]::new(131072 + 4096)
    [Text.Encoding]::ASCII.GetBytes('vhdxfile').CopyTo($bytes, 0)
    $first = [guid]::NewGuid()
    $data = [guid]::NewGuid()
    Write-VhdxHeader $bytes 65536 1 $first $true
    Write-VhdxHeader $bytes 131072 2 $data $true
    $script:basePath = Join-Path $root 'server-root.vhdx'
    [IO.File]::WriteAllBytes($script:basePath, $bytes)
    (Get-Item -LiteralPath $script:basePath).IsReadOnly = $true
    Confirm ((Read-VhdxDataWriteGuid $script:basePath) -eq $data.ToString()) 'Did not select the current valid VHDX header'
    Write-VhdxHeader $bytes 131072 99 $data $false
    $badHeader = Join-Path $root 'header-fallback.vhdx'
    [IO.File]::WriteAllBytes($badHeader, $bytes)
    Confirm ((Read-VhdxDataWriteGuid $badHeader) -eq $first.ToString()) 'Accepted a newer header with an invalid CRC32C'

    $r.checkout.system.layers = @(@{ path = $script:basePath; digest = Get-CheckoutDigest $script:basePath; dataWriteGuid = $data.ToString() })
    $script:linkageValid = $true
    $config = Join-Path $root 'base.vmcx'
    [IO.File]::WriteAllText($config, 'exported config')
    $script:approvedSource = 'E:\sealed\Virtual Hard Disks\server-root.vhdx'
    $script:projectedPath = 'C:\ProgramData\Microsoft\Windows\Virtual Hard Disks\server-root.vhdx'
    $script:sourceVmId = [guid]::NewGuid()
    $script:copyVmId = [guid]::NewGuid()
    $script:copyReports = 0
    $script:drives[0] | Add-Member -NotePropertyName Path -NotePropertyValue $script:approvedSource
    $copy = Compare-VM -Path $config -Copy -GenerateNewId -VhdSourcePath 'E:\sealed\Virtual Hard Disks'
    Confirm ((Get-VMHardDiskDrive -VM $copy.VM).Path -ceq $script:projectedPath -and !$copy.Incompatibilities.Count) 'Expected HomeWin copy report projection'
    $selected = @{configPath=$config; diskPath=$script:approvedSource}
    $source = Get-SealedCheckoutSystem $selected
    Confirm ($script:copyReports -eq 1 -and $source.path -ceq $script:basePath -and
      $source.digest -ceq $r.checkout.system.layers[0].digest -and $source.dataWriteGuid -eq $data.ToString()) 'Sealed root did not report the original physical VHDX identity'
    $script:drives[0].Path = 'E:\other\Virtual Hard Disks\server-root.vhdx'
    Reject { Get-SealedCheckoutSystem $selected } 'hyperv_checkout_export_system_ambiguous'
    $script:drives[0].Path = $script:projectedPath
    Reject { Get-SealedCheckoutSystem $selected } 'hyperv_checkout_export_system_ambiguous'
    $script:drives[0].Path = $script:approvedSource
    $script:unexpectedParent = $badHeader
    Reject { Get-SealedCheckoutSystem $selected } 'hyperv_checkout_base_not_standalone'
    $script:unexpectedParent = $null
    $originalSourceVmId = $script:sourceVmId
    $script:sourceVmId = [guid]::Empty
    Reject { Get-SealedCheckoutSystem $selected } 'hyperv_checkout_export_vm_identity_missing'
    $script:sourceVmId = $originalSourceVmId
    $registeredRoot = Join-Path $root 'registered'
    [IO.Directory]::CreateDirectory($registeredRoot) | Out-Null
    $registeredName = $originalSourceVmId.ToString() + '.vmcx'
    $registeredConfig = Join-Path $registeredRoot $registeredName
    $sealedConfig = Join-Path $root $registeredName
    [IO.File]::Copy($config, $registeredConfig)
    [IO.File]::Copy($config, $sealedConfig)
    $script:registeredVm = [pscustomobject]@{ Id=$originalSourceVmId; Generation=2; State='Off' }
    $script:registeredSettings = @{
        VirtualSystemIdentifier=$originalSourceVmId.ToString()
        VirtualSystemType='Microsoft:Hyper-V:System:Realized'
        ConfigurationDataRoot=$registeredRoot
        ConfigurationFile=$registeredName
    }
    $duplicate = @{configPath=$sealedConfig; diskPath=$script:approvedSource}
    Confirm ((Get-SealedCheckoutSystem $duplicate).digest -ceq $source.digest) 'Exact registered source did not prove the sealed disk'
    [IO.File]::WriteAllText($registeredConfig, 'same GUID, different configuration')
    Reject { Get-SealedCheckoutSystem $duplicate } 'hyperv_checkout_registered_configuration_changed'
    [IO.File]::Copy($config, $registeredConfig, $true)
    $script:drives[0].Path = $script:projectedPath
    Reject { Get-SealedCheckoutSystem $duplicate } 'hyperv_checkout_export_system_ambiguous'
    $script:drives[0].Path = $script:approvedSource
    $script:registeredVm = $null
    Confirm-CheckoutParents

    $script:seedBytes = [IO.File]::ReadAllBytes($script:basePath)
    $script:seedCreates=0; $script:partitionStyle='RAW'
    $script:seedDiskId = [guid]::NewGuid(); $script:seedPartitionId = [guid]::NewGuid()
    $seedRequest = @{ storage = @{path=$root}; guestOs='linux'; logicalBytes=64MB }
    $seed = Get-CheckoutWorkspaceSeed $seedRequest
    Confirm ($seed.initializeFilesystem -ceq 'ext4' -and $seed.baseIdentity.diskId -eq $script:seedDiskId.ToString() -and
      $seed.baseIdentity.partitionId -eq $script:seedPartitionId.ToString() -and $seed.layer.dataWriteGuid -eq $data.ToString()) 'Blank seed physical identity was not confirmed'
    $retrySeed = Get-CheckoutWorkspaceSeed $seedRequest
    Confirm ($retrySeed.layer.digest -ceq $seed.layer.digest -and $script:seedCreates -eq 1) 'Blank seed retry created a different version'
    $ident = Read-StoppedCheckoutWorkspaceIdentity $seed.layer.path $seed.baseIdentity
    Confirm ($ident.partitionId -eq $script:seedPartitionId.ToString()) 'Stopped GPT identity was not read back'
    Reject { Read-StoppedCheckoutWorkspaceIdentity $seed.layer.path @{diskId=$seed.baseIdentity.diskId;partitionId=[guid]::NewGuid()} } 'hyperv_checkout_stopped_workspace_identity_changed'
    (Get-Item -LiteralPath $seed.layer.path).IsReadOnly = $false
    Reject { Get-CheckoutWorkspaceSeed $seedRequest } 'hyperv_checkout_seed_changed'

    $script:linkageValid = $false
    Reject { Confirm-CheckoutParents } 'hyperv_checkout_parent_chain_invalid'
    $script:linkageValid = $true
    $r.checkout.system.layers[0].dataWriteGuid = $first.ToString()
    Reject { Confirm-CheckoutParents } 'hyperv_checkout_parent_unsealed_or_replaced'
    $r.checkout.system.layers[0].dataWriteGuid = $data.ToString()

    $script:parentPath = $script:basePath
    $handoff = Join-Path $root 'handoff'
    $null = New-Item -ItemType Directory -Path $handoff
    $drive = @{ path = $badHeader; slot = $r.checkout.system }
    $copied = Copy-CheckoutDisk $drive $handoff
    Confirm ($copied.dataWriteGuid -ceq $first.ToString() -and $copied.parentDataWriteGuid -ceq $data.ToString()) 'Staged receipt lost layer linkage'
    Confirm ($copied.parentLayers.Count -eq 1 -and $copied.parentLayers[0].path -ceq $script:basePath) 'Staged receipt lost ordered ancestry'
    $again = Copy-CheckoutDisk $drive $handoff
    Confirm ($again.digest -ceq $copied.digest) 'Retry changed the staged disk'
    $script:parentPath = $badHeader
    Reject { Copy-CheckoutDisk $drive $handoff } 'hyperv_checkout_parent_linkage_changed'

    $script:vm = @{ State = 'Running'; MemoryAssigned = 4096 }
    $script:saveCalls = $script:shutdownCalls = 0
    $off = Stop-CheckoutAtReturn $script:vm $r.retention
    Confirm ($off.state -eq 'off' -and $off.reason -eq 'execution_save_failed' -and $script:saveCalls -eq 1 -and $script:shutdownCalls -eq 1) 'Save failure did not retain the graceful disk path'
    $script:dda = $true
    Confirm ((Get-CheckoutExecutionBlock $script:vm $r.retention) -eq 'execution_dda_unsupported') 'DDA was treated as save-compatible'
    $script:dda = $false
    $script:gpuPartition = $true
    Confirm ((Get-CheckoutExecutionBlock $script:vm $r.retention) -eq 'execution_gpu_partition_unqualified') 'Unverified GPU-P was treated as save-compatible'
    $script:parentPath = $script:basePath
    $workspace = @{
        slotId = [guid]::NewGuid().ToString(); source = 'template'; layers = @($r.checkout.system.layers[0].Clone())
        diskId = $script:seedDiskId; partitionId = $script:seedPartitionId
    }
    $r.checkout.workspaces = @($workspace)
    $script:workspaceChild = Get-CheckoutChild $workspace
    [IO.Directory]::CreateDirectory((Split-Path -Parent $script:workspaceChild)) | Out-Null
    [IO.File]::Copy($badHeader, $script:workspaceChild)
    $script:parentDiskId = $script:childDiskId = [guid]::NewGuid()
    $script:resetCalls = 0
    Reject { Confirm-CheckoutWorkspaceIdentity $badHeader $workspace } 'hyperv_checkout_workspace_child_unowned'
    $workspace.layers[0].dataWriteGuid = [guid]::NewGuid().ToString()
    Reject { Confirm-CheckoutWorkspaceIdentity $script:workspaceChild $workspace } 'hyperv_checkout_workspace_reset_unverified'
    Confirm ($script:resetCalls -eq 0) 'An unverified workspace reached the disk reset'
    $workspace.layers[0].dataWriteGuid = $data.ToString()
    Confirm-CheckoutWorkspaceIdentity $script:workspaceChild $workspace
    Confirm ($script:resetCalls -eq 1 -and $script:childDiskId -ne $script:parentDiskId) 'Qualified workspace reset did not complete'
    $resetId = $script:childDiskId
    Confirm-CheckoutWorkspaceIdentity $script:workspaceChild $workspace
    Confirm ($script:resetCalls -eq 1 -and $script:childDiskId -eq $resetId) 'A retry reset an already distinct workspace ID'
    $workspace.source = 'version'
    $script:childDiskId = $script:parentDiskId
    Confirm-CheckoutWorkspaceIdentity $script:workspaceChild $workspace
    Confirm ($script:resetCalls -eq 1 -and $script:lastMountReadOnly) 'Published workspace identity was modified'

    $r.checkout.workspaces = @()
    $r.owner = 'fixture-owner'
    $r.specHash = 'a' * 64
    $r.retention = @{ operationId=$operationId; staging=@{ path=$root }; slotIds=@($slotId); retainExecution=$false }
    $script:vm = @{ Id=[guid]::NewGuid(); State='Running'; MemoryAssigned=4096 }
    $script:shutdownCalls = 0
    $marker = Join-Path $directory '.hitchlet-owner.json'
    Write-CheckoutRecord $marker @{ owner=$r.owner; specHash=$r.specHash; vmId=$script:vm.Id.ToString() }
    $script:drives[0].Path = Get-CheckoutChild $r.checkout.system
    [IO.File]::Copy($badHeader, $script:drives[0].Path)
    $script:verifyOwnedMarker = $true
    $captured = Stage-CheckoutReturn $script:vm
    $replayed = Stage-CheckoutReturn $script:vm
    Confirm ($script:shutdownCalls -eq 1 -and $script:vm.State -eq 'Off' -and
        $captured.vmId -ceq $script:vm.Id.ToString() -and $captured.stopPointId -ceq $replayed.stopPointId -and
        $captured.disks[0].digest -ceq $replayed.disks[0].digest -and (Read-Marker).vmId -ceq $captured.vmId) 'Stop point replay lost the original VM identity'
    $script:verifyOwnedMarker = $false
    'verified'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
