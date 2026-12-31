param([string]$PlanJson)
$ErrorActionPreference = 'Stop'
$plan = $PlanJson | ConvertFrom-Json
$account = [Security.Principal.NTAccount]::new($env:COMPUTERNAME, $plan.account)
if ($account.Translate([Security.Principal.SecurityIdentifier]).IsWellKnown([Security.Principal.WellKnownSidType]::LocalSystemSid)) {
    throw 'hyperv_workspace_account_invalid'
}
$root = Join-Path $env:ProgramData 'Hitchlet'
foreach ($path in @($root, (Join-Path $root 'Workspaces'))) {
    $item = New-Item -ItemType Directory -Path $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'hyperv_workspace_root_reparse' }
}
$root = Join-Path $root 'Workspaces'
foreach ($slot in $plan.workspaces) {
    $disks = @(Get-Disk | Where-Object { $_.Guid -and [guid]$_.Guid -eq [guid]$slot.diskId })
    if ($disks.Count -ne 1 -or $disks[0].IsBoot -or $disks[0].IsSystem -or $disks[0].IsReadOnly) {
        throw 'hyperv_workspace_guest_disk_mismatch'
    }
    $disk = $disks[0]
    if ($disk.IsOffline) { Set-Disk -Number $disk.Number -IsOffline $false }
    $partitions = @(Get-Partition -DiskNumber $disk.Number | Where-Object { $_.Guid -and [guid]$_.Guid -eq [guid]$slot.partitionId })
    if ($partitions.Count -ne 1 -or ($partitions[0] | Get-Volume).FileSystem -ne 'NTFS') {
        throw 'hyperv_workspace_guest_partition_mismatch'
    }
    $partition = $partitions[0]
    $path = (Join-Path $root ([guid]$slot.slotId).ToString()) + '\'
    if ($path -notin $partition.AccessPaths) {
        if (Test-Path -LiteralPath $path) {
            $item = Get-Item -LiteralPath $path -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint -or @(Get-ChildItem -LiteralPath $path -Force).Count) {
                throw 'hyperv_workspace_mount_in_use'
            }
        } else { $null = New-Item -ItemType Directory -Path $path }
        Add-PartitionAccessPath -InputObject $partition -AccessPath $path
    }
    if ($path -notin (Get-Partition -DiskNumber $disk.Number -PartitionNumber $partition.PartitionNumber).AccessPaths) {
        throw 'hyperv_workspace_guest_mount_not_confirmed'
    }
    $acl = Get-Acl -LiteralPath $path
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($account, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.SetAccessRule($rule)
    Set-Acl -LiteralPath $path -AclObject $acl
}
@{ status = 'mounted' } | ConvertTo-Json -Compress
