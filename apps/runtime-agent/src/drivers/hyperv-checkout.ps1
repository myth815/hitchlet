# Internal disk and retention actions for an already bound Runtime namespace.
function Get-CheckoutSlots {
    @($r.checkout.system) + @($r.checkout.workspaces | Where-Object { $_ })
}

function Add-LinuxCheckoutSeed($config) {
    if ($r.spec.linuxBootstrap.account -ceq 'root') { throw 'hyperv_workspace_account_invalid' }
    $asset = Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-linux-workspaces.py'
    $workspaces = @($r.checkout.workspaces | ForEach-Object {
        @{ slotId = $_.slotId; diskId = $_.diskId; partitionId = $_.partitionId; source = $_.source; initializeFilesystem = $_.initializeFilesystem }
    })
    $workspacePlan = @{ account = $r.spec.linuxBootstrap.account; workspaces = $workspaces }
    $service = @'
[Unit]
Description=Mount lease workspaces by GPT identity
After=local-fs.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/local/libexec/hitchlet-workspaces.py

[Install]
WantedBy=multi-user.target
'@
    $config.write_files = @($config.write_files | Where-Object { $_ }) + @(
        @{ path = ('/etc/ssh/hitchlet-authorized-' + $workspacePlan.account); owner = 'root:root'; permissions = '0644'; content = $r.spec.linuxBootstrap.clientPublicKey + "`n" }
        @{ path = '/etc/ssh/sshd_config.d/00-hitchlet-lease.conf'; owner = 'root:root'; permissions = '0644'; content = "AllowUsers $($workspacePlan.account)`nAuthorizedKeysFile /etc/ssh/hitchlet-authorized-%u`nAuthorizedKeysCommand none`n" }
        @{ path = '/usr/local/libexec/hitchlet-workspaces.py'; owner = 'root:root'; permissions = '0644'; content = [IO.File]::ReadAllText($asset) }
        @{ path = '/etc/hitchlet-workspaces.json'; owner = 'root:root'; permissions = '0600'; content = $workspacePlan | ConvertTo-Json -Depth 5 -Compress }
        @{ path = '/etc/systemd/system/hitchlet-workspaces.service'; owner = 'root:root'; permissions = '0644'; content = $service }
    )
    $config.runcmd = @($config.runcmd | Where-Object { $_ }) + @(
        '/usr/bin/systemctl daemon-reload', '/usr/bin/systemctl enable hitchlet-workspaces.service',
        '/usr/bin/systemctl restart hitchlet-workspaces.service', '/usr/bin/systemctl reload ssh.service'
    )
}

function Mount-WindowsCheckout($vm) {
    if ($r.spec.template.guestOs -ne 'windows' -or [string]$vm.State -ne 'Running' -or
        $r.workspaceAccount -cnotmatch '^[A-Za-z_][A-Za-z0-9_.-]{0,31}$') { throw 'hyperv_workspace_mount_not_authorized' }
    $null = @(Get-CheckoutDrives $vm)
    $credentialPath = if ($r.workspaceCredentialFile) { $r.workspaceCredentialFile } else { Join-Path $directory '.hitchlet-guest.xml' }
    Assert-NoReparse $credentialPath
    $credential = Import-Clixml -LiteralPath $credentialPath
    if ($credential -isnot [System.Management.Automation.PSCredential]) { throw 'hyperv_workspace_credential_invalid' }
    $assets = Split-Path -Parent $hitchletProgram
    $program = [IO.File]::ReadAllText((Join-Path $assets 'hyperv-windows-workspaces.ps1'))
    $runner = [ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path $assets 'hyperv-guest-pwsh.ps1')))
    $slots = @($r.checkout.workspaces | ForEach-Object { @{ slotId = $_.slotId; diskId = $_.diskId; partitionId = $_.partitionId } })
    $plan = @{ account = $r.workspaceAccount; workspaces = $slots } | ConvertTo-Json -Depth 5 -Compress
    $result = @(Invoke-Command -VMId $vm.Id -Credential $credential -ErrorAction Stop -ScriptBlock $runner -ArgumentList $program,@($plan))
    if ($result.Count -ne 1 -or ($result[0] | ConvertFrom-Json).status -cne 'mounted') { throw 'hyperv_workspace_mount_unconfirmed' }
    return $result[0]
}

function Get-CheckoutChild($slot) {
    $id = ([guid]$slot.slotId).ToString()
    Join-Path (Join-Path $directory 'checkout-disks') "$id.vhdx"
}

function Read-VhdxDataWriteGuid([string]$path) {
    if (!('HitchletVhdxHeader' -as [type])) {
        Add-Type -Path (Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-vhdx-header.cs')
    }
    [HitchletVhdxHeader]::ReadDataWriteGuid($path).ToString()
}

function Get-CheckoutDigest([string]$path) {
    'sha256:' + (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-CheckoutVhdx([string]$path, [string]$parent) {
    Assert-NoReparse $path
    $vhd = Get-VHD -Path $path -ErrorAction Stop
    if ($vhd.VhdFormat -ne 'VHDX') { throw 'hyperv_checkout_vhdx_required' }
    if ($parent) {
        if ($vhd.VhdType -ne 'Differencing' -or !$vhd.ParentPath -or (Full $vhd.ParentPath) -ine (Full $parent)) {
            throw 'hyperv_checkout_parent_linkage_changed'
        }
    } elseif ($vhd.ParentPath -or $vhd.VhdType -notin @('Fixed', 'Dynamic')) {
        throw 'hyperv_checkout_base_not_standalone'
    }
}

function Get-RegisteredCheckoutSource([string]$config) {
    $sourceId = [guid]::Empty
    if (![guid]::TryParseExact([IO.Path]::GetFileNameWithoutExtension($config), 'D', [ref]$sourceId) -or
        $sourceId -eq [guid]::Empty) { return }

    # The export filename locates the VM. Its realized configuration proves the binding.
    $vms = @(Get-VM -ErrorAction Stop | Where-Object { $_.Id -eq $sourceId })
    if (!$vms.Count) { return }
    $settings = @(Get-CimInstance -Namespace 'root/virtualization/v2' -ClassName Msvm_VirtualSystemSettingData -Filter (
        "VirtualSystemIdentifier = '$sourceId' AND VirtualSystemType = 'Microsoft:Hyper-V:System:Realized'"
    ) -ErrorAction Stop)
    if ($vms.Count -ne 1 -or $settings.Count -ne 1 -or
        [guid]$settings[0].VirtualSystemIdentifier -ne $sourceId -or
        $settings[0].VirtualSystemType -cne 'Microsoft:Hyper-V:System:Realized') {
        throw 'hyperv_checkout_registered_source_unverified'
    }
    $root = [string]$settings[0].ConfigurationDataRoot
    $relativeConfig = [string]$settings[0].ConfigurationFile
    if (![IO.Path]::IsPathFullyQualified($root) -or !$relativeConfig -or
        [IO.Path]::IsPathRooted($relativeConfig) -or [IO.Path]::GetExtension($relativeConfig) -ine '.vmcx') {
        throw 'hyperv_checkout_registered_source_unverified'
    }
    $registeredConfig = Full (Join-Path $root $relativeConfig)
    if (!(Inside $root $registeredConfig)) { throw 'hyperv_checkout_registered_source_unverified' }
    Assert-NoReparse $registeredConfig
    if ($registeredConfig -ine $config -and (Get-CheckoutDigest $registeredConfig) -cne (Get-CheckoutDigest $config)) {
        throw 'hyperv_checkout_registered_configuration_changed'
    }
    return $vms[0]
}

function Get-SealedCheckoutSystem($source) {
    $config = Full $source.configPath
    $path = Full $source.diskPath
    Assert-NoReparse $config
    Assert-NoReparse $path
    if (!(Get-Item -LiteralPath $path -Force -ErrorAction Stop).IsReadOnly) { throw 'hyperv_checkout_system_writable' }
    $sourceVm = Get-RegisteredCheckoutSource $config
    if (!$sourceVm) {
        # The in-place compatibility report keeps the source paths intact.
        $report = Compare-VM -Path $config -Register -ErrorAction Stop
        if (!$report.Path -or (Full $report.Path) -ine $config) {
            throw 'hyperv_checkout_export_configuration_changed'
        }
        $sourceVm = $report.VM
    }
    if (!$sourceVm -or $sourceVm.Generation -ne 2 -or [string]$sourceVm.State -ne 'Off') {
        throw 'hyperv_checkout_export_not_stopped_gen2'
    }
    $sourceVmId = [guid]::Empty
    if (![guid]::TryParse([string]$sourceVm.Id, [ref]$sourceVmId) -or $sourceVmId -eq [guid]::Empty) {
        throw 'hyperv_checkout_export_vm_identity_missing'
    }
    $disks = @(Get-VMHardDiskDrive -VM $sourceVm -ErrorAction Stop)
    if ($disks.Count -ne 1 -or !$disks[0].Path -or (Full $disks[0].Path) -ine $path -or
        $disks[0].ControllerType -ne 'SCSI' -or $disks[0].ControllerNumber -ne 0) {
        throw 'hyperv_checkout_export_system_ambiguous'
    }
    if (@(Get-VMDvdDrive -VM $sourceVm -ErrorAction Stop | Where-Object Path).Count) {
        throw 'hyperv_checkout_export_external_media'
    }
    Assert-CheckoutVhdx $path $null
    if (!(Test-VHD -Path $path -ErrorAction Stop)) { throw 'hyperv_checkout_export_vhdx_invalid' }
    return @{path = $path; digest = Get-CheckoutDigest $path; dataWriteGuid = Read-VhdxDataWriteGuid $path}
}

function Get-CheckoutWorkspaceSeed($request) {
    $root = Full $request.storage.path
    Assert-NoReparse $root
    if (!(Get-Item -LiteralPath $root -Force -ErrorAction Stop).PSIsContainer -or
        $request.guestOs -notin @('linux','windows') -or
        $request.logicalBytes -lt 64MB -or $request.logicalBytes -gt 8TB -or
        $request.logicalBytes % 1MB -ne 0) { throw 'hyperv_checkout_seed_request_invalid' }
    $bucket = Join-Path (Join-Path $root '.hitchlet-checkout-seeds') $request.guestOs
    $key = ([long]$request.logicalBytes).ToString([Globalization.CultureInfo]::InvariantCulture)
    $target = Join-Path $bucket $key
    $work = Join-Path $bucket (".$key.building")
    $path = Join-Path $target 'disk.vhdx'
    $guardPath = Join-Path $bucket (".$key.lock")
    Assert-NoReparse $guardPath
    $null = [IO.Directory]::CreateDirectory($bucket)
    Assert-NoReparse $guardPath
    $guard = [IO.File]::Open($guardPath, 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        $seal = Join-Path $target 'seal.json'
        $receipt = Read-CheckoutRecord $seal
        if (!(Test-Path -LiteralPath $target)) {
            $staged = Join-Path $work 'disk.vhdx'
            $stageSeal = Join-Path $work 'seal.json'
            Assert-NoReparse $staged
            Assert-NoReparse $stageSeal
            if (Test-Path -LiteralPath $work) {
                if (@(Get-ChildItem -LiteralPath $work -Force | Where-Object Name -notin @('disk.vhdx','seal.json')).Count) {
                    throw 'hyperv_checkout_seed_staging_changed'
                }
                if (Test-Path -LiteralPath $staged) {
                    $previous = $null
                    try { $previous = Get-VHD -Path $staged -ErrorAction Stop } catch { <# interrupted unpublished file #> }
                    if ($previous.Attached) { Dismount-VHD -Path $staged -ErrorAction Stop }
                    Remove-Item -LiteralPath $staged -Force -ErrorAction Stop
                }
                if (Test-Path -LiteralPath $stageSeal) { Remove-Item -LiteralPath $stageSeal -Force }
            }
            $null = [IO.Directory]::CreateDirectory($work)
            $null = New-VHD -Path $staged -Dynamic -SizeBytes ([long]$request.logicalBytes) -ErrorAction Stop
            $attached = Mount-VHD -Path $staged -NoDriveLetter -Passthru -ErrorAction Stop
            try {
                $disk = $attached | Get-Disk -ErrorAction Stop
                if ($disk.IsBoot -or $disk.IsSystem -or $disk.PartitionStyle -ne 'RAW' -or $disk.IsReadOnly) {
                    throw 'hyperv_checkout_seed_not_blank'
                }
                if ($disk.IsOffline) { Set-Disk -Number $disk.Number -IsOffline $false -ErrorAction Stop }
                $null = Initialize-Disk -Number $disk.Number -PartitionStyle GPT -ErrorAction Stop
                $partitionType = if ($request.guestOs -eq 'linux') { '{0fc63daf-8483-4772-8e79-3d69d8477de4}' } else { '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}' }
                $part = New-Partition -DiskNumber $disk.Number -UseMaximumSize -GptType $partitionType -ErrorAction Stop
                if ($request.guestOs -eq 'windows') {
                    $volume = Format-Volume -Partition $part -FileSystem NTFS -Confirm:$false -ErrorAction Stop
                    if ($volume.FileSystem -ne 'NTFS') { throw 'hyperv_checkout_seed_ntfs_unconfirmed' }
                }
                $disk = Get-Disk -Number $disk.Number -ErrorAction Stop
                $baseIdentity = Get-CheckoutPartitionIdentity $disk
            } finally { Dismount-VHD -Path $staged -ErrorAction Stop }
            Assert-CheckoutVhdx $staged $null
            if (!(Test-VHD -Path $staged -ErrorAction Stop)) { throw 'hyperv_checkout_seed_vhdx_invalid' }
            (Get-Item -LiteralPath $staged -Force).IsReadOnly = $true
            $receipt = @{ guestOs = $request.guestOs; logicalBytes = [long]$request.logicalBytes; layer = @{
                path = $path; digest = Get-CheckoutDigest $staged; dataWriteGuid = Read-VhdxDataWriteGuid $staged
            }; baseIdentity = $baseIdentity }
            if ($request.guestOs -eq 'linux') { $receipt.initializeFilesystem = 'ext4' }
            [IO.File]::WriteAllText($stageSeal, ($receipt | ConvertTo-Json -Depth 8 -Compress))
            [IO.Directory]::Move($work, $target)
        }
        Assert-CheckoutVhdx $path $null
        if (!$receipt -or $receipt.guestOs -cne $request.guestOs -or $receipt.logicalBytes -ne $request.logicalBytes -or
            $receipt.layer.path -ine $path -or (Get-VHD -Path $path -ErrorAction Stop).Size -ne $request.logicalBytes -or
            !(Get-Item -LiteralPath $path -Force -ErrorAction Stop).IsReadOnly -or
            $receipt.layer.digest -cne (Get-CheckoutDigest $path) -or
            $receipt.layer.dataWriteGuid -ine (Read-VhdxDataWriteGuid $path)) { throw 'hyperv_checkout_seed_changed' }
        return $receipt
    } finally { $guard.Dispose() }
}

function Confirm-CheckoutParents {
    $verified = @{}
    foreach ($slot in Get-CheckoutSlots) {
        $parent = $null
        foreach ($layer in $slot.layers) {
            $path = Full $layer.path
            if (Inside $directory $path) { throw 'hyperv_checkout_parent_inside_lease' }
            $expected = @($layer.digest, $layer.dataWriteGuid, $parent) -join '|'
            if ($verified.ContainsKey($path)) {
                if ($verified[$path] -cne $expected) { throw 'hyperv_checkout_layer_conflict' }
            } else {
                Assert-CheckoutVhdx $path $parent
                if (!(Get-Item -LiteralPath $path -Force).IsReadOnly -or
                    (Read-VhdxDataWriteGuid $path) -ine $layer.dataWriteGuid -or
                    (Get-CheckoutDigest $path) -cne $layer.digest) {
                    throw 'hyperv_checkout_parent_unsealed_or_replaced'
                }
                $verified[$path] = $expected
            }
            $parent = $path
        }
        # Hyper-V checks the actual parent-locator identifiers throughout the chain.
        if (!(Test-VHD -Path $parent -ErrorAction Stop)) { throw 'hyperv_checkout_parent_chain_invalid' }
    }
}

function New-CheckoutChild($slot) {
    $path = Get-CheckoutChild $slot
    $parent = $slot.layers[-1].path
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force
    Assert-NoReparse $path
    if (!(Test-Path -LiteralPath $path)) {
        $null = New-VHD -Path $path -ParentPath $parent -Differencing -ErrorAction Stop
    }
    Assert-CheckoutVhdx $path $parent
    if ((Get-Item -LiteralPath $path -Force).IsReadOnly -or !(Test-VHD -Path $path -ErrorAction Stop)) {
        throw 'hyperv_checkout_child_invalid'
    }
    return $path
}

function Read-CheckoutPartition($disk) {
    if ($disk.IsBoot -or $disk.IsSystem -or $disk.PartitionStyle -ne 'GPT') { throw 'hyperv_workspace_gpt_data_disk_required' }
    $partitions = @(Get-Partition -DiskNumber $disk.Number -ErrorAction Stop | Where-Object {
        $_.GptType -and [guid]$_.GptType -ne [guid]'e3c9e316-0b5c-4db8-817d-f92df00215ae'
    })
    if ($partitions.Count -ne 1 -or [guid]$partitions[0].GptType -notin @(
        [guid]'ebd0a0a2-b9e5-4433-87c0-68b6b72699c7', [guid]'0fc63daf-8483-4772-8e79-3d69d8477de4'
    )) { throw 'hyperv_workspace_single_gpt_partition_required' }
    $partitions[0]
}

function Get-CheckoutPartitionIdentity($disk) {
    $partition = Read-CheckoutPartition $disk
    if (!$disk.Guid -or !$partition.Guid -or [guid]$disk.Guid -eq [guid]::Empty -or
        [guid]$partition.Guid -eq [guid]::Empty) { throw 'hyperv_checkout_gpt_identity_missing' }
    return @{diskId = ([guid]$disk.Guid).ToString(); partitionId = ([guid]$partition.Guid).ToString()}
}

function Read-StoppedCheckoutWorkspaceIdentity([string]$path, $slot) {
    $attached = Mount-VHD -Path $path -ReadOnly -NoDriveLetter -Passthru -ErrorAction Stop
    try {
        $disk = $attached | Get-Disk -ErrorAction Stop
        if ($disk.IsOffline) { Set-Disk -Number $disk.Number -IsOffline $false -ErrorAction Stop }
        $workspace = Get-CheckoutPartitionIdentity (Get-Disk -Number $disk.Number -ErrorAction Stop)
        if ($workspace.diskId -ine $slot.diskId -or $workspace.partitionId -ine $slot.partitionId) {
            throw 'hyperv_checkout_stopped_workspace_identity_changed'
        }
        return $workspace
    } finally { Dismount-VHD -Path $path -ErrorAction Stop }
}

function Confirm-CheckoutWorkspaceIdentity([string]$path, $slot) {
    $owned = @($r.checkout.workspaces | Where-Object { $_.slotId -eq $slot.slotId })
    if ($owned.Count -ne 1) { throw 'hyperv_checkout_workspace_child_unowned' }
    $slot = $owned[0]
    $seed = $slot.source -eq 'template'
    $path = Full $path
    if ($path -ine (Full (Get-CheckoutChild $slot)) -or !(Inside $directory $path)) {
        throw 'hyperv_checkout_workspace_child_unowned'
    }
    $layer = $slot.layers[-1]
    Assert-CheckoutVhdx $path $layer.path
    $vhd = Get-VHD -Path $path -ErrorAction Stop
    if ($vhd.Attached -and $null -ne $vhd.DiskNumber) {
        Dismount-VHD -Path $path -ErrorAction Stop
        $vhd = Get-VHD -Path $path -ErrorAction Stop
    }
    if ($seed) {
        Assert-NoReparse $layer.path
        $parent = Get-VHD -Path $layer.path -ErrorAction Stop
        if (!$vhd.DiskIdentifier -or !$parent.DiskIdentifier) { throw 'hyperv_workspace_vpd_identity_not_confirmed' }
        if ($vhd.DiskIdentifier -eq $parent.DiskIdentifier) {
            if ($vhd.Attached -or (Get-Item -LiteralPath $path -Force).IsReadOnly -or
                !(Get-Item -LiteralPath $layer.path -Force).IsReadOnly -or
                (Inside $directory $layer.path) -or
                (Read-VhdxDataWriteGuid $layer.path) -ine $layer.dataWriteGuid -or
                (Get-CheckoutDigest $layer.path) -cne $layer.digest -or
                !(Test-VHD -Path $path -ErrorAction Stop)) {
                throw 'hyperv_checkout_workspace_reset_unverified'
            }
            # ResetDiskIdentifier prompts separately from the common Confirm parameter.
            $null = Set-VHD -Path $path -ResetDiskIdentifier -Confirm:$false -Force -ErrorAction Stop
            $reset = (Get-VHD -Path $path -ErrorAction Stop).DiskIdentifier
            if (!$reset -or $reset -eq $parent.DiskIdentifier) { throw 'hyperv_workspace_vpd_identity_not_confirmed' }
        }
    }
    $attached = Mount-VHD -Path $path -ReadOnly:(!$seed) -NoDriveLetter -Passthru -ErrorAction Stop
    try {
        $disk = $attached | Get-Disk -ErrorAction Stop
        if ($disk.IsOffline) { Set-Disk -Number $disk.Number -IsOffline $false -ErrorAction Stop }
        $disk = Get-Disk -Number $disk.Number -ErrorAction Stop
        $partition = Read-CheckoutPartition $disk
        if ([guid]$disk.Guid -ne [guid]$slot.diskId -or [guid]$partition.Guid -ne [guid]$slot.partitionId) {
            if (!$seed) { throw 'hyperv_published_workspace_identity_changed' }
            if (!('HitchletWorkspaceGpt' -as [type])) {
                Add-Type -Path (Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-workspace-gpt.cs')
            }
            [HitchletWorkspaceGpt]::SetIdentity($disk.Number, $partition.PartitionNumber,
                [guid]$disk.Guid, [guid]$partition.Guid, [guid]$slot.diskId, [guid]$slot.partitionId)
            $disk = Get-Disk -Number $disk.Number -ErrorAction Stop
            $partition = Read-CheckoutPartition $disk
        }
        if ([guid]$disk.Guid -ne [guid]$slot.diskId -or [guid]$partition.Guid -ne [guid]$slot.partitionId) {
            throw 'hyperv_workspace_identity_not_confirmed'
        }
    } finally { Dismount-VHD -Path $path -ErrorAction Stop }
}

function Get-FreeCheckoutLocations($vm, [bool]$reserveTool) {
    $used = [Collections.Generic.HashSet[int]]::new()
    if ($reserveTool) { $null = $used.Add(63) }
    # Hard disks and DVD drives on Generation 2 share controller 0's LUNs.
    foreach ($drive in @(Get-VMHardDiskDrive -VM $vm -ErrorAction Stop) + @(Get-VMDvdDrive -VM $vm -ErrorAction Stop)) {
        if ($drive.ControllerNumber -eq 0 -and (!$drive.ControllerType -or $drive.ControllerType -eq 'SCSI')) {
            $null = $used.Add([int]$drive.ControllerLocation)
        }
    }
    foreach ($lun in 0..63) { if (!$used.Contains($lun)) { $lun } }
}

function Set-CheckoutDrives($vm, [bool]$linux) {
    if ($vm.Generation -ne 2) { throw 'hyperv_checkout_generation_unsupported' }
    if (@(Get-VMSnapshot -VM $vm -ErrorAction Stop).Count) { throw 'hyperv_checkout_native_checkpoint_present' }
    Set-VM -VM $vm -CheckpointType Disabled -ErrorAction Stop
    Confirm-CheckoutParents
    $system = New-CheckoutChild $r.checkout.system
    $drives = @(Get-VMHardDiskDrive -VM $vm -ErrorAction Stop)
    if ($linux) {
        if (@($drives | Where-Object { $_.Path -ieq $system }).Count -ne 1) { throw 'hyperv_checkout_system_missing' }
    } else {
        $placeholder = Join-Path (Join-Path $directory 'import-disks') (Split-Path -Leaf $r.spec.template.parentDisks[0])
        $boot = @($drives | Where-Object { $_.Path -ieq $system -or $_.Path -ieq $placeholder })
        if ($boot.Count -ne 1) { throw 'hyperv_checkout_system_ambiguous' }
        if ($boot[0].Path -ine $system) { Set-VMHardDiskDrive -VMHardDiskDrive $boot[0] -Path $system -ErrorAction Stop }
    }
    $free = @(Get-FreeCheckoutLocations $vm ($r.spec.toolDisk.mode -eq 'differencing'))
    # Linux still needs its NoCloud DVD. Reserve capacity before attaching any workspace.
    $needsDvd = $linux -and @(Get-VMDvdDrive -VM $vm -ErrorAction Stop).Count -eq 0
    $pending = @($r.checkout.workspaces | Where-Object { $_ -and (Get-CheckoutChild $_) -notin $drives.Path })
    if (($pending.Count + [int]$needsDvd) -gt $free.Count) { throw 'hyperv_checkout_scsi_slots_exhausted' }
    for ($index = 0; $index -lt $pending.Count; $index++) {
        $slot = $pending[$index]
        $path = New-CheckoutChild $slot
        Confirm-CheckoutWorkspaceIdentity $path $slot
        Add-VMHardDiskDrive -VM $vm -ControllerType SCSI -ControllerNumber 0 -ControllerLocation $free[$index] -Path $path -ErrorAction Stop
    }
}

function Get-CheckoutDrives($vm) {
    $drives = @(Get-VMHardDiskDrive -VM $vm -ErrorAction Stop)
    $locations = [Collections.Generic.HashSet[int]]::new()
    foreach ($slot in Get-CheckoutSlots) {
        $path = Get-CheckoutChild $slot
        $match = @($drives | Where-Object Path -ieq $path)
        if ($match.Count -ne 1 -or $match[0].ControllerType -ne 'SCSI' -or $match[0].ControllerNumber -ne 0 -or
            !$locations.Add([int]$match[0].ControllerLocation)) { throw 'hyperv_checkout_attachment_mismatch' }
        Assert-CheckoutVhdx $path $slot.layers[-1].path
        @{ slot = $slot; path = $path; location = [int]$match[0].ControllerLocation }
    }
    $tools = @($drives | Where-Object Path -ieq (Join-Path $directory 'tool.vhdx'))
    $expectedTools = [int]($r.spec.toolDisk.mode -eq 'differencing')
    if ($tools.Count -ne $expectedTools -or $drives.Count -ne (@(Get-CheckoutSlots).Count + $expectedTools)) {
        throw 'hyperv_checkout_drive_set_changed'
    }
}

function Get-CheckoutReturnMarker { Join-Path $directory '.hitchlet-checkout-return.json' }
function Get-CheckoutCustodyMarker { Join-Path $directory '.hitchlet-checkout-custody.json' }

function Assert-CheckoutCustody {
    $custody = Read-CheckoutRecord (Get-CheckoutCustodyMarker)
    if ($custody -and $custody.allocationKey -cne $r.checkoutCustody -and
        !($r.action -eq 'resume-checkout' -and $custody.allocationKey -ceq $r.checkoutResume.allocationKey -and
          $custody.operationId -ceq $r.checkoutResume.operationId -and $custody.compatibility -ceq $r.checkoutResume.compatibility)) {
        throw 'hyperv_checkout_execution_custody_changed'
    }
}

function Open-CheckoutMutationLock {
    $path = Join-Path $directory '.hitchlet-checkout.lock'
    Assert-NoReparse $path
    [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'None')
}

function Write-CheckoutRecord([string]$path, $value) {
    $temp = "$path.tmp"
    Assert-NoReparse $temp
    [IO.File]::WriteAllText($temp, ($value | ConvertTo-Json -Depth 18 -Compress))
    [IO.File]::Move($temp, $path, $true)
}

function Get-CheckoutFileReceipt([string]$path) {
    Assert-NoReparse $path
    $file = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    if ($file.PSIsContainer) { throw 'hyperv_checkout_file_required' }
    [ordered]@{ path = $file.FullName; sizeBytes = [long]$file.Length; digest = Get-CheckoutDigest $path }
}

function Copy-CheckoutDisk($drive, [string]$root) {
    $path = Join-Path $root (([guid]$drive.slot.slotId).ToString() + '.vhdx')
    $temp = "$path.tmp"
    Assert-NoReparse $path
    Assert-NoReparse $temp
    # Open with no shared write access. The stopped lease keeps its own copy
    # until Storage acknowledges every published layer.
    $source = [IO.File]::Open($drive.path, 'Open', 'Read', 'Read')
    try {
        if (!(Test-Path -LiteralPath $path)) {
            if (Test-Path -LiteralPath $temp) { [IO.File]::Delete($temp) }
            $output = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
            try { $source.CopyTo($output); $output.Flush($true) } finally { $output.Dispose() }
            [IO.File]::Move($temp, $path)
        }
        $receipt = Get-CheckoutFileReceipt $path
        if ($receipt.sizeBytes -ne $source.Length -or $receipt.digest -cne (Get-CheckoutDigest $drive.path)) {
            throw 'hyperv_checkout_staged_disk_changed'
        }
        (Get-Item -LiteralPath $path -Force).IsReadOnly = $true
        $parent = $drive.slot.layers[-1]
        Assert-CheckoutVhdx $path $parent.path
        if (!(Test-VHD -Path $path -ErrorAction Stop)) { throw 'hyperv_checkout_staged_chain_invalid' }
        $receipt.slotId = $drive.slot.slotId
        $receipt.logicalBytes = [long](Get-VHD -Path $path -ErrorAction Stop).Size
        $receipt.dataWriteGuid = Read-VhdxDataWriteGuid $path
        $receipt.parentDigest = $parent.digest
        $receipt.parentDataWriteGuid = $parent.dataWriteGuid
        $receipt.parentLayers = @($drive.slot.layers)
        if ($drive.slot.slotId -ne $r.checkout.system.slotId) {
            $receipt.workspace = Read-StoppedCheckoutWorkspaceIdentity $path $drive.slot
        }
        return $receipt
    } finally { $source.Dispose() }
}

function Read-CheckoutRecord([string]$path) {
    Assert-NoReparse $path
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    [IO.File]::ReadAllText($path) | ConvertFrom-Json -AsHashtable
}

function Get-CheckoutSavedState($vm) {
    if ([string]$vm.State -ne 'Saved' -or $vm.MemoryAssigned -ne 0) {
        throw 'hyperv_checkout_compute_release_unconfirmed'
    }
    $id = $vm.Id.ToString()
    Assert-Tree $directory
    $files = @(Get-ChildItem -LiteralPath $vm.ConfigurationLocation -File -Recurse -Force | Where-Object {
        $_.BaseName -ieq $id -and $_.Extension -in @('.vmcx', '.vmrs', '.vmgs')
    })
    foreach ($ext in @('.vmcx', '.vmrs')) {
        if (@($files | Where-Object Extension -eq $ext).Count -ne 1) { throw 'hyperv_checkout_native_dependency_missing' }
    }
    if ($vm.Generation -eq 2 -and @($files | Where-Object Extension -eq '.vmgs').Count -ne 1) {
        throw 'hyperv_checkout_guest_state_missing'
    }
    if ($r.spec.linuxBootstrap) {
        foreach ($name in @('seed.iso', 'seed.pub')) {
            $dependencies = @(Get-ChildItem -LiteralPath (Join-Path $directory $name) -File -Force -ErrorAction Stop)
            if ($dependencies.Count -ne 1) { throw 'hyperv_checkout_nocloud_dependency_missing' }
            $files += $dependencies
        }
        $media = @(Get-VMDvdDrive -VM $vm -ErrorAction Stop | Where-Object Path)
        if ($media.Count -ne 1 -or $media[0].Path -ine (Join-Path $directory 'seed.iso')) { throw 'hyperv_checkout_nocloud_media_changed' }
    }
    if ($r.spec.toolDisk.mode -eq 'differencing') {
        $files += Get-Item -LiteralPath (Join-Path $directory 'tool.vhdx') -Force -ErrorAction Stop
    }
    $receipts = @($files | Sort-Object FullName | ForEach-Object { Get-CheckoutFileReceipt $_.FullName })
    $machine = [guid](Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid -ErrorAction Stop)
    if ($machine -eq [guid]::Empty) { throw 'hyperv_checkout_host_identity_missing' }
    $binding = [ordered]@{ id = $id; host = $machine.ToString(); runtime = $r.projectRuntime; resources = $r.spec.resources; switch = $r.spec.switchName; disks = $r.checkout; files = $receipts }
    $hash = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes(($binding | ConvertTo-Json -Depth 18 -Compress)))
    @{ state = 'saved'; compatibility = 'sha256:' + [Convert]::ToHexString($hash).ToLowerInvariant(); dependencies = $receipts }
}

function Get-CheckoutExecutionBlock($vm, $request) {
    if (!$request.retainExecution) { return }
    if ($request.slotIds.Count -ne @(Get-CheckoutSlots).Count) { return 'execution_requires_complete_checkout' }
    if ($request.guestFlushOperationId -cne $request.operationId) { return 'execution_guest_flush_unconfirmed' }
    try {
        if (@(Get-VMAssignableDevice -VM $vm -ErrorAction Stop).Count) { return 'execution_dda_unsupported' }
        if (@(Get-VMGpuPartitionAdapter -VM $vm -ErrorAction Stop).Count) { return 'execution_gpu_partition_unqualified' }
    } catch { return 'execution_device_inventory_unavailable' }
}

function Stop-CheckoutAtReturn($vm, $request) {
    $reason = Get-CheckoutExecutionBlock $vm $request
    if ($request.retainExecution -and !$reason) {
        if ([string]$vm.State -eq 'Running') {
            try { $null = Save-VM -VM $vm -ErrorAction Stop } catch { $reason = 'execution_save_failed' }
            $vm = Get-OwnedVm
        }
        if ([string]$vm.State -eq 'Saved') {
            try { return Get-CheckoutSavedState $vm } catch { $reason = 'execution_dependencies_unconfirmed' }
        }
        if (!$reason) { $reason = 'execution_save_unconfirmed' }
    }
    if ([string]$vm.State -eq 'Saved' -and $request.retainExecution -and $request.guestFlushOperationId -ceq $request.operationId) {
        # Saved memory is optional. The guest flushed before the save and the
        # disk chain remains at that stop point if native state is unusable.
        Remove-VMSavedState -VM $vm -Confirm:$false -ErrorAction Stop
    } elseif ([string]$vm.State -eq 'Running') {
        $null = Stop-VM -VM $vm -Confirm:$false -ErrorAction Stop
    }
    $vm = Get-OwnedVm
    if (!$vm -or [string]$vm.State -ne 'Off' -or $vm.MemoryAssigned -ne 0) { throw 'hyperv_checkout_graceful_stop_unconfirmed' }
    $execution = @{ state = 'off' }
    if ($reason) { $execution.reason = $reason }
    return $execution
}

function Stage-CheckoutReturn($vm) {
    $request = $r.retention
    $id = ([guid]$request.operationId).ToString()
    $parent = Full $request.staging.path
    $root = Join-Path (Join-Path $parent '.hitchlet-checkout-handoffs') $id
    if ($root -ieq $directory -or (Inside $directory $root)) { throw 'hyperv_checkout_staging_inside_lease' }
    Assert-NoReparse $root
    if (!(Get-Item -LiteralPath $parent -Force -ErrorAction Stop).PSIsContainer) { throw 'hyperv_checkout_staging_root_missing' }
    $checkoutReturnMarker = Get-CheckoutReturnMarker
    $definition = (@($r.owner, $vm.Id.ToString(), $request) | ConvertTo-Json -Depth 9 -Compress)
    $record = Read-CheckoutRecord $checkoutReturnMarker
    if (!$record) {
        $record = @{ definition = $definition; operationId = $id; stopPointId = [guid]::NewGuid().ToString() }
        Write-CheckoutRecord $checkoutReturnMarker $record
    }
    if ($record.definition -cne $definition) { throw 'hyperv_checkout_return_owner_changed' }
    $drives = @(Get-CheckoutDrives $vm | Where-Object { $_.slot.slotId -in $request.slotIds })
    if ($drives.Count -ne $request.slotIds.Count) { throw 'hyperv_checkout_return_slot_mismatch' }
    if (!$record.execution) {
        $record.execution = Stop-CheckoutAtReturn $vm $request
        Write-CheckoutRecord $checkoutReturnMarker $record
    }
    $vm = Get-OwnedVm
    if (!$vm -or ($record.execution.state -eq 'off' -and [string]$vm.State -ne 'Off') -or
        ($record.execution.state -eq 'saved' -and [string]$vm.State -ne 'Saved') -or $vm.MemoryAssigned -ne 0) {
        throw 'hyperv_checkout_stop_point_changed'
    }
    Confirm-CheckoutParents
    $null = [IO.Directory]::CreateDirectory($root)
    Assert-NoReparse $root
    $lockPath = Join-Path $root '.lock'
    Assert-NoReparse $lockPath
    $guard = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        $stagingMarker = Join-Path $root 'owner.json'
        $owner = Read-CheckoutRecord $stagingMarker
        if (!$owner) {
            if (@(Get-ChildItem -LiteralPath $root -Force | Where-Object Name -notin @('.lock', 'owner.json.tmp')).Count) {
                throw 'hyperv_checkout_staging_owner_missing'
            }
            Write-CheckoutRecord $stagingMarker @{ definition = $definition; stopPointId = $record.stopPointId }
        } elseif ($owner.definition -cne $definition -or $owner.stopPointId -cne $record.stopPointId) {
            throw 'hyperv_checkout_staging_owner_changed'
        }
        $disks = @(foreach ($drive in $drives) { Copy-CheckoutDisk $drive $root })
        return @{ operationId = $id; stopPointId = $record.stopPointId; vmId = $vm.Id.ToString(); disks = $disks; execution = $record.execution }
    } finally { $guard.Dispose() }
}

function Restore-CheckoutExecution($vm) {
    $resume = $r.checkoutResume
    $return = Get-CheckoutReturnMarker
    $custodyPath = Get-CheckoutCustodyMarker
    $record = Read-CheckoutRecord $return
    $custody = Read-CheckoutRecord $custodyPath
    $alreadyClaimed = $custody -and $custody.allocationKey -ceq $resume.allocationKey -and
        $custody.operationId -ceq $resume.operationId -and $custody.compatibility -ceq $resume.compatibility
    if (!$alreadyClaimed -and (!$record -or $record.operationId -cne $resume.operationId -or
        $record.execution.state -cne 'saved' -or $record.execution.compatibility -cne $resume.compatibility)) {
        throw 'hyperv_checkout_execution_reference_changed'
    }
    if ($resume.phase -eq 'activate') {
        if (!$alreadyClaimed -or [string]$vm.State -ne 'Running') { throw 'hyperv_checkout_execution_not_running' }
        if ($record -and $record.operationId -cne $resume.operationId) { throw 'hyperv_checkout_execution_stop_point_changed' }
        if ($record) { [IO.File]::Delete($return) }
        return Vm-Observation $vm
    }
    if ([string]$vm.State -eq 'Saved') {
        if (Get-CheckoutExecutionBlock $vm $r.retention) { throw 'hyperv_checkout_execution_device_changed' }
        Confirm-CheckoutParents
        $saved = Get-CheckoutSavedState $vm
        if ($saved.compatibility -cne $resume.compatibility) { throw 'hyperv_checkout_execution_dependencies_changed' }
        foreach ($drive in Get-CheckoutDrives $vm) {
            $disk = @($resume.disks | Where-Object slotId -ceq $drive.slot.slotId)
            if ($disk.Count -ne 1 -or (Get-CheckoutDigest $drive.path) -cne $disk[0].digest) {
                throw 'hyperv_checkout_execution_disk_changed'
            }
        }
    } elseif (!$alreadyClaimed -or [string]$vm.State -ne 'Running') {
        throw 'hyperv_checkout_execution_state_changed'
    }
    if ($resume.phase -eq 'verify') { return @{ compatible = $true } }
    if ($resume.phase -ne 'start') { throw 'hyperv_checkout_execution_action_invalid' }
    if (!$alreadyClaimed) {
        Write-CheckoutRecord $custodyPath @{ allocationKey = $resume.allocationKey; operationId = $resume.operationId; compatibility = $resume.compatibility }
    }
    if ([string]$vm.State -eq 'Saved') { $null = Start-VM -VM $vm -ErrorAction Stop }
    $vm = Get-OwnedVm
    if (!$vm -or [string]$vm.State -ne 'Running') { throw 'hyperv_checkout_execution_start_unconfirmed' }
    return Vm-Observation $vm
}
