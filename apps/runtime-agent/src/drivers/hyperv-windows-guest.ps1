param([string]$Mode, [string]$PublicRequestJson, [int]$BudgetMs, [string]$ToolImage, [string]$ExpectedHostKeyFingerprint, [bool]$FirstBoot, [string]$StandbyHostKeyFingerprint)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$watch = [Diagnostics.Stopwatch]::StartNew()
$r = $PublicRequestJson | ConvertFrom-Json
if ($Mode -notin @('inspect','apply','standby','rekey') -or $r.guestOs -ne 'windows' -or $r.architecture -ne 'amd64' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'guest_platform_invalid' }
if ($r.account -notmatch '^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$' -or $BudgetMs -lt 1 -or $BudgetMs -gt 30000) { throw 'guest_request_invalid' }
if (($Mode -eq 'standby' -or $StandbyHostKeyFingerprint) -and (!$FirstBoot -or $r.account -cne 'workspace' -or $r.toolDisk -or $ExpectedHostKeyFingerprint)) { throw 'guest_standby_request_invalid' }
$root = Join-Path $env:ProgramData 'Hitchlet'
$config = Join-Path $root 'sshd_config'
$stateFile = Join-Path $root 'bootstrap-state.json'
$hostKey = Join-Path $root 'ssh_host_ed25519_key'
$authorized = Join-Path $root 'authorized_keys'
$sshd = Join-Path $env:SystemRoot 'System32\OpenSSH\sshd.exe'
$keygen = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh-keygen.exe'
$sha = [Security.Cryptography.SHA256]::Create()
function Fingerprint([string]$key) {
    $parts = $key.Trim() -split ' +'
    if ($parts.Count -lt 2 -or $parts[0] -cne 'ssh-ed25519') { throw 'guest_key_invalid' }
    $blob = [Convert]::FromBase64String($parts[1])
    return 'SHA256:' + [Convert]::ToBase64String($sha.ComputeHash($blob)).TrimEnd('=')
}
function HashBytes([byte[]]$bytes) {
    return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()
}
$requestHash = $null
if ($Mode -ne 'standby') {
    if ((Fingerprint $r.clientPublicKey) -cne $r.clientPublicKeyFingerprint) { throw 'guest_client_key_mismatch' }
    $requestHash = HashBytes ([Text.Encoding]::UTF8.GetBytes($PublicRequestJson))
}
$service = Get-CimInstance Win32_Service -Filter "Name='sshd'"
$expectedServicePath = '"' + $sshd + '" -f "' + $config + '"'
# Template prepares this dedicated SSH service/account once. No installer,
# service takeover, firewall change, user creation or workload runtime is hidden here.
if (!$service -or $service.PathName.ToLowerInvariant() -cne $expectedServicePath.ToLowerInvariant() -or !(Test-Path -LiteralPath $sshd) -or !(Test-Path -LiteralPath $keygen)) { throw 'guest_template_ssh_not_prepared' }
$account = Get-LocalUser -Name $r.account -ErrorAction Stop
function PrivateAcl([string]$path, [bool]$directory) {
    if ($directory) { $acl = New-Object Security.AccessControl.DirectorySecurity } else { $acl = New-Object Security.AccessControl.FileSecurity }
    $acl.SetAccessRuleProtection($true,$false)
    # ssh-keygen creates the key as the bootstrap user; LocalSystem sshd requires a privileged owner.
    $acl.SetOwner((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')))
    foreach ($sid in @('S-1-5-18','S-1-5-32-544')) {
        $identity = New-Object Security.Principal.SecurityIdentifier($sid)
        if ($directory) {
            $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
        } else { $rule = New-Object Security.AccessControl.FileSystemAccessRule($identity,'FullControl','Allow') }
        $acl.AddAccessRule($rule)
    }
    if ($directory) {
        # Traverse only; private host keys/state do not inherit tenant read rights.
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($account.SID,'Traverse','None','None','Allow')))
    }
    Set-Acl -LiteralPath $path -AclObject $acl
}
function WriteState($state) {
    $temporary = Join-Path $root ('state-' + [Guid]::NewGuid().ToString() + '.tmp')
    $state | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $temporary -Encoding UTF8
    PrivateAcl $temporary $false
    if (Test-Path -LiteralPath $stateFile) { [IO.File]::Replace($temporary,$stateFile,[NullString]::Value) }
    else { [IO.File]::Move($temporary,$stateFile) }
}
function InitializeJournal($state) {
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    PrivateAcl $root $true
    WriteState $state
}
function SetupComplete {
    return (Get-ItemPropertyValue -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\State' -Name ImageState) -eq 'IMAGE_STATE_COMPLETE'
}
function ClearSetupAnswer {
    foreach ($file in 'Panther\Unattend\Unattend.xml','Panther\Unattend.xml') {
        $answer = Join-Path $env:SystemRoot $file
        if (Test-Path -LiteralPath $answer) { Remove-Item -LiteralPath $answer -Force }
    }
}
function KeyFileText([string]$key) {
    if (!$key) { return '' }
    return $key.Trim() + [Environment]::NewLine
}
function AuthorizationAcl([string]$path) {
    PrivateAcl $path $false
    $acl = Get-Acl -LiteralPath $path
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($account.SID,'Read','Allow')))
    Set-Acl -LiteralPath $path -AclObject $acl
}
function BindStandbyClientKey([string]$key) {
    $temporary = Join-Path $root ('key-' + [Guid]::NewGuid().ToString() + '.tmp')
    try {
        [IO.File]::WriteAllText($temporary, (KeyFileText $key), [Text.Encoding]::ASCII)
        # The replacement must carry the same explicit owner and access rules.
        AuthorizationAcl $temporary
        [IO.File]::Replace($temporary,$authorized,[NullString]::Value)
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
}
function ConfigureSsh($state, [string]$key) {
    & $keygen -t ed25519 -N '' -f $hostKey -q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'guest_host_key_generation_failed' }
    PrivateAcl $hostKey $false
    [IO.File]::WriteAllText($authorized, (KeyFileText $key), [Text.Encoding]::ASCII)
    AuthorizationAcl $authorized
    $settings = @("Port 22", "ListenAddress 0.0.0.0", "HostKey `"$hostKey`"", "AuthorizedKeysFile `"$authorized`"", "AllowUsers $($r.account)", "PubkeyAuthentication yes", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "AllowTcpForwarding no", "PermitTunnel no", "Subsystem sftp internal-sftp")
    if ($Mode -eq 'standby') { $settings += 'AuthenticationMethods publickey' }
    $settings | Set-Content -LiteralPath $config -Encoding Ascii
    PrivateAcl $config $false
    & $sshd -t -f $config
    if ($LASTEXITCODE -ne 0) { throw 'guest_sshd_config_invalid' }
    $state.configHash = HashBytes ([IO.File]::ReadAllBytes($config))
    $state.hostKeyFingerprint = Fingerprint ((Get-Content -LiteralPath ($hostKey+'.pub') -Raw).Trim())
    WriteState $state
    Set-Service -Name sshd -StartupType Automatic
    Start-Service -Name sshd
}
function ReadSetupAssets($state) {
    if (!(Test-Path -LiteralPath ($hostKey+'.pub') -PathType Leaf) -or !(Test-Path -LiteralPath $authorized -PathType Leaf) -or !(Test-Path -LiteralPath $config -PathType Leaf)) { return $null }
    if (!$state.configHash -or $state.configHash -cne (HashBytes ([IO.File]::ReadAllBytes($config)))) { return $null }
    $public = (Get-Content -LiteralPath ($hostKey+'.pub') -Raw).Trim()
    if ($state.hostKeyFingerprint -cne (Fingerprint $public)) { return $null }
    return $public
}
function HasSshListener($current) {
    if ($current.State -ne 'Running') { return $false }
    return @(Get-NetTCPConnection -State Listen -LocalPort 22 -ErrorAction SilentlyContinue | Where-Object {$_.OwningProcess -eq $current.ProcessId}).Count -ne 0
}
function Receipt([string]$public, [string]$keyFingerprint) {
    $receipt = [ordered]@{}
    foreach ($property in $r.PSObject.Properties) { if ($property.Name -ne 'clientPublicKey') { $receipt[$property.Name] = $property.Value } }
    $receipt.status='applied';$receipt.hostPublicKey=$public;$receipt.hostKeyFingerprint=$keyFingerprint;$receipt.observedAt=[DateTime]::UtcNow.ToString('o')
    return $receipt
}
function Resolve-ToolVolume([bool]$configure) {
    if (!$r.toolDisk) { return }
    $readOnly = $r.toolDisk.mode -eq 'read_only'
    if ($readOnly) {
        $image = Get-DiskImage -ImagePath $ToolImage -ErrorAction Stop
        if (!$image.Attached -and $configure) {
            $image = Mount-DiskImage -ImagePath $ToolImage -Access ReadOnly -NoDriveLetter -PassThru
        }
        if (!$image.Attached) { throw 'guest_tool_image_unmounted' }
        $disk = $image | Get-Disk
    } else {
        $drive = @(Get-CimInstance Win32_DiskDrive | Where-Object SCSILogicalUnit -eq 63)
        if ($drive.Count -ne 1) { throw 'guest_tool_disk_ambiguous' }
        $disk = Get-Disk -Number $drive[0].Index
    }
    if ($disk.IsBoot -or $disk.IsSystem -or $disk.IsReadOnly -ne $readOnly) { throw 'guest_tool_write_policy_mismatch' }
    if ($disk.IsOffline) {
        if (!$configure) { throw 'guest_tool_disk_offline' }
        Set-Disk -Number $disk.Number -IsOffline $false
    }
    $partition = @(Get-Partition -DiskNumber $disk.Number | Where-Object Type -eq Basic)
    if ($partition.Count -ne 1) { throw 'guest_tool_partition_ambiguous' }
    if ($configure -and $partition[0].DriveLetter -ne 'U') {
        if ($partition[0].DriveLetter -match '^[A-Z]$') {
            Set-Partition -DiskNumber $disk.Number -PartitionNumber $partition[0].PartitionNumber -NewDriveLetter U
        } else {
            Add-PartitionAccessPath -DiskNumber $disk.Number -PartitionNumber $partition[0].PartitionNumber -AccessPath 'U:\'
        }
    }
    $toolPartition = Get-Partition -DriveLetter U
    if ($toolPartition.DiskNumber -ne $disk.Number -or $toolPartition.PartitionNumber -ne $partition[0].PartitionNumber -or
        (Get-Volume -DriveLetter U).FileSystem -ne 'NTFS') { throw 'guest_tool_drive_mismatch' }
    if ($r.toolDisk.workspaceJunctions.Count) {
        # A lease template supplies this independent data disk. Exclude a guest
        # mounted SMB/file-backed disk, a mapped drive, and the boot/system disk.
        $work = Get-Partition -DriveLetter W
        $workDisk = Get-Disk -Number $work.DiskNumber
        $workVolume = Get-Volume -DriveLetter W
        if ($workDisk.Number -eq $disk.Number -or $workDisk.IsSystem -or $workDisk.IsBoot -or
            $workDisk.IsReadOnly -or $workDisk.IsOffline -or $work.IsReadOnly -or
            $workDisk.BusType -notin @('SCSI','ATA','ATAPI','SAS','SATA','NVMe') -or
            $workVolume.DriveType -ne 'Fixed' -or $workVolume.FileSystem -ne 'NTFS') { throw 'guest_workspace_disk_invalid' }
        $workspace = Get-Item -LiteralPath 'W:\Workspace' -Force
        if (!$workspace.PSIsContainer -or ($workspace.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'guest_workspace_root_invalid' }
    }
}
function Resolve-ProjectVolume([bool]$configure) {
    if (!$r.projectVolumeId) { return }
    $expected = [Guid]::Parse([string]$r.projectVolumeId)
    $drive = @(Get-CimInstance Win32_DiskDrive | Where-Object SCSILogicalUnit -eq 62)
    if ($drive.Count -ne 1) { throw 'guest_project_disk_ambiguous' }
    $disk = Get-Disk -Number $drive[0].Index
    if ($disk.IsBoot -or $disk.IsSystem -or $disk.IsReadOnly) { throw 'guest_project_requires_writable_data_disk' }
    if ($disk.IsOffline) {
        if (!$configure) { throw 'guest_project_disk_offline' }
        Set-Disk -Number $disk.Number -IsOffline $false
    }
    $partition = @(Get-Partition -DiskNumber $disk.Number | Where-Object {$_.Type -eq 'Basic' -and $_.Guid -and ([Guid]$_.Guid) -eq $expected})
    if ($partition.Count -ne 1) { throw 'guest_project_partition_unconfirmed' }
    $existing = Get-Partition -DriveLetter P -ErrorAction SilentlyContinue
    if ($existing -and ($existing.DiskNumber -ne $disk.Number -or $existing.PartitionNumber -ne $partition[0].PartitionNumber)){ throw 'guest_project_drive_letter_in_use' }
    if (!$existing -and $configure) {
        if ($partition[0].DriveLetter -match '^[A-Z]$') {
            Set-Partition -DiskNumber $disk.Number -PartitionNumber $partition[0].PartitionNumber -NewDriveLetter P
        } else {
            Add-PartitionAccessPath -DiskNumber $disk.Number -PartitionNumber $partition[0].PartitionNumber -AccessPath 'P:\'
        }
        $existing = Get-Partition -DriveLetter P
    }
    if (!$existing -or (Get-Volume -DriveLetter P).FileSystem -ne 'NTFS') { throw 'guest_project_mount_unconfirmed' }
    $workspace = Get-Item -LiteralPath 'P:\Workspace' -Force
    if (!$workspace.PSIsContainer -or ($workspace.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'guest_project_directory_invalid' }
}
function ReadApplied($state, [bool]$repairTool = $false) {
    if ($state.requestHash -cne $requestHash) { throw 'guest_bootstrap_identity_changed' }
    $public = ReadSetupAssets $state
    if (!$public -or ($StandbyHostKeyFingerprint -and $state.hostKeyFingerprint -cne $StandbyHostKeyFingerprint) -or
        !(HasSshListener (Get-CimInstance Win32_Service -Filter "Name='sshd'")) -or
        [IO.File]::ReadAllText($authorized).Trim() -cne $r.clientPublicKey.Trim()) { return $null }
    $keyFingerprint = $state.hostKeyFingerprint
    if ($ExpectedHostKeyFingerprint) {
        if ($state.status -ne 'applied' -or $keyFingerprint -cne $ExpectedHostKeyFingerprint -or !(Test-Path -LiteralPath $hostKey -PathType Leaf)) { return $null }
        $keyFromPrivate = @(& $keygen -y -f $hostKey)
        if ($LASTEXITCODE -ne 0 -or $keyFromPrivate.Count -ne 1 -or (Fingerprint $keyFromPrivate[0]) -cne $ExpectedHostKeyFingerprint) { return $null }
    }
    Resolve-ToolVolume $repairTool
    Resolve-ProjectVolume $repairTool
    return (Receipt $public $keyFingerprint)
}
if ($Mode -eq 'rekey') {
    if ($ExpectedHostKeyFingerprint -or $StandbyHostKeyFingerprint -or $r.projectVolumeId) { throw 'guest_checkout_rekey_request_invalid' }
    $interactiveState = Join-Path $root 'interactive-access.json'
    foreach ($path in @($root,$stateFile,$config,$authorized,$hostKey,($hostKey+'.pub'),$interactiveState)) {
        if ((Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'guest_checkout_rekey_path_replaced'
        }
    }
    $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    if ($state.status -ceq 'applied' -and $state.requestHash -ceq $requestHash) {
        $applied = ReadApplied $state
        if (!$applied) { throw 'guest_checkout_rekey_readback_changed' }
        $applied | ConvertTo-Json -Depth 12 -Compress; return
    }
    if ($state.status -ceq 'applied') {
        if (!(ReadSetupAssets $state) -or "AllowUsers $($r.account)" -cnotin @(Get-Content -LiteralPath $config)) {
            throw 'guest_checkout_rekey_old_identity_unconfirmed'
        }
        $state = [ordered]@{status='rekeying';requestHash=$requestHash;previousHostKeyFingerprint=$state.hostKeyFingerprint;configHash=$null;hostKeyFingerprint=$null}
        WriteState $state
    } elseif ($state.status -cne 'rekeying' -or $state.requestHash -cne $requestHash) {
        throw 'guest_checkout_rekey_identity_changed'
    }
    Stop-Service -Name sshd -ErrorAction Stop
    # Retire the old lease's interactive password as well as its managed SSH key.
    $bytes = [byte[]]::new(32)
    [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    $secret = ConvertTo-SecureString ('A1!' + [Convert]::ToBase64String($bytes)) -AsPlainText -Force
    try { Set-LocalUser -InputObject $account -Password $secret -ErrorAction Stop }
    finally { $secret.Dispose(); [Array]::Clear($bytes,0,$bytes.Length) }
    foreach ($path in @($hostKey,($hostKey+'.pub'),$authorized,$interactiveState)) {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force -ErrorAction Stop }
    }
    Resolve-ToolVolume $true
    ConfigureSsh $state $r.clientPublicKey
    while ($watch.ElapsedMilliseconds -lt $BudgetMs) {
        $applied = ReadApplied $state
        if ($applied -and $state.hostKeyFingerprint -cne $state.previousHostKeyFingerprint) {
            $state.status = 'applied'
            WriteState $state
            $applied | ConvertTo-Json -Depth 12 -Compress; return
        }
        Start-Sleep -Milliseconds 100
    }
    throw 'guest_checkout_rekey_unconfirmed'
}
if ($Mode -eq 'standby') {
    if (!(SetupComplete)) { @{status='pending'} | ConvertTo-Json -Compress; return }
    if (!$account.Enabled -or @(Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | Where-Object UserName -like '*\workspace').Count) {
        @{status='used'} | ConvertTo-Json -Compress; return
    }
    if ((Test-Path -LiteralPath $root) -and @(Get-ChildItem -LiteralPath $root -Force).Count -ne 0) {
        $state = if (Test-Path -LiteralPath $stateFile -PathType Leaf) {
            Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
        }
        # Setup may time out after starting sshd. Finish only the original
        # unclaimed preparation with its pinned config and empty authorization.
        if ($state.status -cne 'preparing' -or $state.requestHash -or
            !(Test-Path -LiteralPath $hostKey -PathType Leaf) -or !(ReadSetupAssets $state) -or
            (Get-Item -LiteralPath $authorized).Length -ne 0) {
            @{status='used'} | ConvertTo-Json -Compress; return
        }
    } else {
        if ($service.State -ne 'Stopped') { @{status='used'} | ConvertTo-Json -Compress; return }
        if (@(Get-NetTCPConnection -State Listen -LocalPort 22 -ErrorAction SilentlyContinue).Count) { throw 'guest_ssh_port_in_use' }
        ClearSetupAnswer
        $state = [ordered]@{requestHash=$null;status='preparing';configHash=$null;hostKeyFingerprint=$null}
        InitializeJournal $state
        # No client has access until a claim installs its key.
        ConfigureSsh $state ''
    }
    while ($watch.ElapsedMilliseconds -lt $BudgetMs) {
        if (HasSshListener (Get-CimInstance Win32_Service -Filter "Name='sshd'")) {
            $state.status='standby';WriteState $state
            @{status='prepared';hostKeyFingerprint=$state.hostKeyFingerprint} | ConvertTo-Json -Compress
            return
        }
        Start-Sleep -Milliseconds 100
    }
    throw 'guest_standby_ssh_start_not_confirmed'
}
$state = $null
if (Test-Path -LiteralPath $stateFile) {
    try {
        $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
        if ($state.status -cin @('standby','binding')) {
            $binding = $state.status -ceq 'binding'
            if (!$StandbyHostKeyFingerprint -or $StandbyHostKeyFingerprint -cne $state.hostKeyFingerprint -or
                ($binding -and $state.requestHash -cne $requestHash) -or
                (!$binding -and $state.requestHash)) { throw 'guest_standby_identity_mismatch' }
            $public = ReadSetupAssets $state
            if (!$public -or !(Test-Path -LiteralPath $hostKey -PathType Leaf) -or
                !(HasSshListener $service)) {
                @{status='unknown';reason='guest_standby_changed'} | ConvertTo-Json -Compress; return
            }
            $keyText = KeyFileText $r.clientPublicKey
            $currentKey = [IO.File]::ReadAllText($authorized)
            if ($currentKey -and (!$binding -or $currentKey -cne $keyText)) {
                @{status='unknown';reason='guest_standby_changed'} | ConvertTo-Json -Compress; return
            }
            if ($Mode -eq 'inspect') { @{status='not_applied'} | ConvertTo-Json -Compress; return }
            if (!$binding) {
                $state.requestHash=$requestHash
                $state.status='binding'
                WriteState $state
            }
            if (!$currentKey) { BindStandbyClientKey $r.clientPublicKey }
            if ([IO.File]::ReadAllText($authorized) -cne $keyText) { throw 'guest_standby_key_write_failed' }
            $state.status='applied'
            WriteState $state
            Receipt $public $StandbyHostKeyFingerprint | ConvertTo-Json -Depth 12 -Compress
            return
        }
        if ($state.status -ne 'applied') {
            # Initial bootstrap did not persist its final commit. The owner can
            # reclaim this clone; a later inspect or apply cannot finalize it.
            @{status='unknown';reason='guest_original_bootstrap_incomplete'} | ConvertTo-Json -Compress; return
        }
        $applied = ReadApplied $state ($Mode -eq 'apply' -and [bool]$ExpectedHostKeyFingerprint)
    } catch {
        if (!$ExpectedHostKeyFingerprint) { throw }
        $applied = $null
    }
    if ($applied) { $applied | ConvertTo-Json -Depth 12 -Compress; return }
    @{status='unknown';reason='guest_initialization_incomplete_or_changed'} | ConvertTo-Json -Compress; return
}
if ($StandbyHostKeyFingerprint) {
    @{status='unknown';reason='guest_standby_state_missing'} | ConvertTo-Json -Compress; return
}
if ($ExpectedHostKeyFingerprint) {
    @{status='unknown';reason='guest_original_bootstrap_state_missing'} | ConvertTo-Json -Compress; return
}
if ((Test-Path -LiteralPath $hostKey) -or (Test-Path -LiteralPath $config) -or (Test-Path -LiteralPath $authorized)) { throw 'guest_unowned_ssh_material_present' }
if ($service.State -ne 'Stopped' -or @(Get-NetTCPConnection -State Listen -LocalPort 22 -ErrorAction SilentlyContinue).Count -ne 0) { throw 'guest_ssh_port_in_use' }
if ($FirstBoot -and !(SetupComplete)) {
    @{status='unknown';reason='guest_windows_setup_pending'} | ConvertTo-Json -Compress; return
}
if ($Mode -eq 'inspect') { @{status='not_applied'} | ConvertTo-Json -Compress; return }
if ($FirstBoot) { ClearSetupAnswer }
Resolve-ToolVolume $true
Resolve-ProjectVolume $true
$state = [ordered]@{requestHash=$requestHash;status='preparing';configHash=$null;hostKeyFingerprint=$null}
InitializeJournal $state
ConfigureSsh $state $r.clientPublicKey
while ($watch.ElapsedMilliseconds -lt $BudgetMs) {
    $applied=ReadApplied $state
    if ($applied) { $state.status='applied';WriteState $state;$applied | ConvertTo-Json -Depth 12 -Compress;return }
    Start-Sleep -Milliseconds 100
}
@{status='unknown';reason='guest_ssh_start_not_confirmed'} | ConvertTo-Json -Compress
