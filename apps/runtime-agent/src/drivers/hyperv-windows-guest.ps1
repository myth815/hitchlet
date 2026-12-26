param([string]$Mode, [string]$PublicRequestJson, [int]$BudgetMs, [string]$ToolImage, [string]$ExpectedHostKeyFingerprint, [bool]$FirstBoot)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$watch = [Diagnostics.Stopwatch]::StartNew()
$r = $PublicRequestJson | ConvertFrom-Json
if ($Mode -notin @('inspect','apply') -or $r.guestOs -ne 'windows' -or $r.architecture -ne 'amd64' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'guest_platform_invalid' }
if ($r.account -notmatch '^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$' -or $BudgetMs -lt 1 -or $BudgetMs -gt 30000) { throw 'guest_request_invalid' }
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
if ((Fingerprint $r.clientPublicKey) -cne $r.clientPublicKeyFingerprint) { throw 'guest_client_key_mismatch' }
$requestHash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($PublicRequestJson))).Replace('-','').ToLowerInvariant()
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
    # Windows PowerShell 5.1 binds $null to an empty string for this .NET string argument.
    if (Test-Path -LiteralPath $stateFile) { [IO.File]::Replace($temporary,$stateFile,[NullString]::Value) }
    else { [IO.File]::Move($temporary,$stateFile) }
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
function ReadApplied($state, [bool]$repairTool = $false) {
    if ($state.requestHash -cne $requestHash) { throw 'guest_bootstrap_identity_changed' }
    if (!(Test-Path -LiteralPath ($hostKey+'.pub')) -or !(Test-Path -LiteralPath $authorized) -or !(Test-Path -LiteralPath $config)) { return $null }
    $current = Get-CimInstance Win32_Service -Filter "Name='sshd'"
    if ($current.State -ne 'Running') { return $null }
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 22 -ErrorAction SilentlyContinue | Where-Object {$_.OwningProcess -eq $current.ProcessId})
    if ($listeners.Count -eq 0 -or (Get-Content -LiteralPath $authorized -Raw).Trim() -cne $r.clientPublicKey.Trim()) { return $null }
    $configBytes = [IO.File]::ReadAllBytes($config)
    $configHash = [BitConverter]::ToString($sha.ComputeHash($configBytes)).Replace('-','').ToLowerInvariant()
    if (!$state.configHash -or $state.configHash -cne $configHash) { return $null }
    $public = (Get-Content -LiteralPath ($hostKey+'.pub') -Raw).Trim()
    $keyFingerprint = Fingerprint $public
    if ($state.hostKeyFingerprint -cne $keyFingerprint) { return $null }
    if ($ExpectedHostKeyFingerprint) {
        if ($state.status -ne 'applied' -or $keyFingerprint -cne $ExpectedHostKeyFingerprint -or !(Test-Path -LiteralPath $hostKey -PathType Leaf)) { return $null }
        $keyFromPrivate = @(& $keygen -y -f $hostKey)
        if ($LASTEXITCODE -ne 0 -or $keyFromPrivate.Count -ne 1 -or (Fingerprint $keyFromPrivate[0]) -cne $ExpectedHostKeyFingerprint) { return $null }
    }
    Resolve-ToolVolume $repairTool
    $receipt = [ordered]@{}
    foreach ($property in $r.PSObject.Properties) { if ($property.Name -ne 'clientPublicKey') { $receipt[$property.Name] = $property.Value } }
    $receipt.status='applied';$receipt.hostPublicKey=$public;$receipt.hostKeyFingerprint=$keyFingerprint;$receipt.observedAt=[DateTime]::UtcNow.ToString('o')
    return $receipt
}
$state = $null
if (Test-Path -LiteralPath $stateFile) {
    try {
        $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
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
if ($ExpectedHostKeyFingerprint) {
    @{status='unknown';reason='guest_original_bootstrap_state_missing'} | ConvertTo-Json -Compress; return
}
if ((Test-Path -LiteralPath $hostKey) -or (Test-Path -LiteralPath $config) -or (Test-Path -LiteralPath $authorized)) { throw 'guest_unowned_ssh_material_present' }
if ($service.State -ne 'Stopped' -or @(Get-NetTCPConnection -State Listen -LocalPort 22 -ErrorAction SilentlyContinue).Count -ne 0) { throw 'guest_ssh_port_in_use' }
if ($FirstBoot) {
    $image = Get-ItemPropertyValue -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\State' -Name ImageState
    if ($image -ne 'IMAGE_STATE_COMPLETE') {
        @{status='unknown';reason='guest_windows_setup_pending'} | ConvertTo-Json -Compress; return
    }
}
if ($Mode -eq 'inspect') { @{status='not_applied'} | ConvertTo-Json -Compress; return }
if ($FirstBoot) {
    foreach ($file in 'Panther\Unattend\Unattend.xml','Panther\Unattend.xml') {
        $answer = Join-Path $env:SystemRoot $file
        if (Test-Path -LiteralPath $answer) { Remove-Item -LiteralPath $answer -Force }
    }
}
Resolve-ToolVolume $true
New-Item -ItemType Directory -Path $root -Force | Out-Null
PrivateAcl $root $true
$state = [ordered]@{requestHash=$requestHash;status='preparing';configHash=$null;hostKeyFingerprint=$null}
WriteState $state
& $keygen -t ed25519 -N '""' -f $hostKey -q | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'guest_host_key_generation_failed' }
PrivateAcl $hostKey $false
$r.clientPublicKey.Trim() | Set-Content -LiteralPath $authorized -Encoding Ascii
PrivateAcl $authorized $false
$acl = Get-Acl -LiteralPath $authorized
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($account.SID,'Read','Allow')))
Set-Acl -LiteralPath $authorized -AclObject $acl
@("Port 22", "ListenAddress 0.0.0.0", "HostKey `"$hostKey`"", "AuthorizedKeysFile `"$authorized`"", "AllowUsers $($r.account)", "PubkeyAuthentication yes", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "AllowTcpForwarding no", "PermitTunnel no", "Subsystem sftp internal-sftp") | Set-Content -LiteralPath $config -Encoding Ascii
PrivateAcl $config $false
& $sshd -t -f $config
if ($LASTEXITCODE -ne 0) { throw 'guest_sshd_config_invalid' }
$state.configHash=[BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($config))).Replace('-','').ToLowerInvariant()
$state.hostKeyFingerprint=Fingerprint ((Get-Content -LiteralPath ($hostKey+'.pub') -Raw).Trim())
WriteState $state
Set-Service -Name sshd -StartupType Automatic
Start-Service -Name sshd
while ($watch.ElapsedMilliseconds -lt $BudgetMs) {
    $applied=ReadApplied $state
    if ($applied) { $state.status='applied';WriteState $state;$applied | ConvertTo-Json -Depth 12 -Compress;return }
    Start-Sleep -Milliseconds 100
}
@{status='unknown';reason='guest_ssh_start_not_confirmed'} | ConvertTo-Json -Compress
