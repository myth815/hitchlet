# Only the owned, stopped differencing disk is writable. The host retains one
# DPAPI-protected local administrator for later PowerShell Direct operations.
function New-GuestPassword {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return 'A1!' + [Convert]::ToBase64String($bytes)
}

function New-GuestAnswer([string]$adminPassword, [string]$workspacePassword, [string]$locale) {
    # Windows Setup's hidden Password format is an encoding, not encryption.
    # Keep this single-use answer inside the clone and delete it after OOBE.
    $admin = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($adminPassword + 'Password'))
    $workspace = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($workspacePassword + 'Password'))
    $language = if ($locale) {
        @"
    <component name="Microsoft-Windows-International-Core" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <InputLocale>$locale</InputLocale><SystemLocale>$locale</SystemLocale>
      <UILanguage>$locale</UILanguage><UserLocale>$locale</UserLocale>
    </component>
"@
    }
    return @"
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
  <settings pass="specialize">
    <component name="Microsoft-Windows-Deployment" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Description>Remove stale audit sign-in data from the generalized image</Description>
          <Path>pwsh.exe -NoProfile -NonInteractive -Command "Remove-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -Name AutoLogonSID,DefaultPassword -ErrorAction SilentlyContinue"</Path>
        </RunSynchronousCommand>
      </RunSynchronous>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <ComputerName>*</ComputerName>
    </component>
  </settings>
  <settings pass="oobeSystem">
$language
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <OOBE>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Name>HitchletBoot</Name><Group>Administrators</Group>
            <Password><Value>$admin</Value><PlainText>false</PlainText></Password>
          </LocalAccount>
          <LocalAccount wcm:action="add">
            <Name>workspace</Name><Group>Users</Group>
            <Password><Value>$workspace</Value><PlainText>false</PlainText></Password>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
    </component>
  </settings>
</unattend>
"@
}

function Clear-WindowsSetupMount {
    $mount = Join-Path $directory 'windows-setup'
    if (!(Test-Path -LiteralPath $mount)) { return }
    # If the configuring process was interrupted, detach only this allocation's child.
    if ($r.checkout) {
        $path = Get-CheckoutChild $r.checkout.system
        Assert-NoReparse $path
        if ((Test-Path -LiteralPath $path) -and (Get-VHD -Path $path).Attached) { Dismount-VHD -Path $path }
        [IO.Directory]::Delete($mount)
        return
    }
    foreach ($parent in $r.spec.template.parentDisks) {
        $child = Join-Path (Join-Path $directory 'disks') (Split-Path -Leaf $parent)
        if (!(Test-Path -LiteralPath $child)) { continue }
        Assert-NoReparse $child
        $vhd = Get-VHD -Path $child
        if ($vhd.Attached -and $vhd.ParentPath -ieq $parent) { Dismount-VHD -Path $child }
    }
    [IO.Directory]::Delete($mount)
}

function Use-WindowsSystemVolume([string]$path, [bool]$probe) {
    $credential = Join-Path $directory '.hitchlet-guest.xml'
    $mount = Join-Path $directory 'windows-setup'
    New-Item -ItemType Directory -Path $mount | Out-Null
    $attached = Mount-VHD -Path $path -NoDriveLetter -ReadOnly:$probe -Passthru
    try {
        $disk = $attached | Get-Disk
        $partitions = @(Get-Partition -DiskNumber $disk.Number | Where-Object Type -eq 'Basic')
        foreach ($partition in $partitions) {
            Add-PartitionAccessPath -InputObject $partition -AccessPath ($mount + '\')
            try {
                $state = Join-Path $mount 'Windows\Setup\State\State.ini'
                if (!(Test-Path -LiteralPath $state)) { continue }
                if ((Get-Content -LiteralPath $state -Raw) -notmatch 'IMAGE_STATE_GENERALIZE_RESEAL_TO_OOBE') {
                    throw 'hyperv_windows_image_not_generalized'
                }
                if ($probe) { return $true }
                $answer = Join-Path $mount 'Windows\Panther\Unattend\Unattend.xml'
                if (!(Test-Path -LiteralPath $credential)) {
                    if (Test-Path -LiteralPath $answer) { throw 'hyperv_windows_existing_answer' }
                    $password = ConvertTo-SecureString (New-GuestPassword) -AsPlainText -Force
                    $account = [pscredential]::new('HitchletBoot', $password)
                    $account | Export-Clixml -LiteralPath "$credential.tmp"
                    Move-Item -LiteralPath "$credential.tmp" -Destination $credential
                }
                $account = Import-Clixml -LiteralPath $credential
                if (!(Test-Path -LiteralPath $answer)) {
                    $locale = (Get-WinSystemLocale).Name
                    if (!(Test-Path -LiteralPath (Join-Path $mount "Windows\System32\$locale"))) { $locale = '' }
                    $xml = New-GuestAnswer ($account.GetNetworkCredential().Password) (New-GuestPassword) $locale
                    New-Item -Path (Split-Path -Parent $answer) -ItemType Directory -Force | Out-Null
                    [IO.File]::WriteAllText("$answer.tmp", $xml, [Text.UTF8Encoding]::new($false))
                    Move-Item -LiteralPath "$answer.tmp" -Destination $answer
                }
                return $true
            } finally {
                Remove-PartitionAccessPath -InputObject $partition -AccessPath ($mount + '\')
            }
        }
    } finally {
        Dismount-VHD -Path $path
        [IO.Directory]::Delete($mount)
    }
    return $false
}

function Initialize-WindowsClone($vm) {
    $credential = Join-Path $directory '.hitchlet-guest.xml'
    $ready = Join-Path $directory '.hitchlet-first-boot'
    if (Test-Path -LiteralPath $ready) {
        if (!(Test-Path -LiteralPath $credential)) { throw 'hyperv_guest_credential_missing' }
        return
    }
    Clear-WindowsSetupMount
    if ($r.checkout) {
        $path = Get-CheckoutChild $r.checkout.system
        if (!(Use-WindowsSystemVolume $path $false)) { throw 'hyperv_windows_system_volume_missing' }
        [IO.File]::WriteAllText($ready, $vm.Id.ToString())
        return
    }
    $children = Join-Path $directory 'disks'
    $candidates = @(foreach ($entry in (Get-VMFirmware -VM $vm).BootOrder) {
        $path = $entry.Device.Path
        if (!$path -or !(Inside $children $path)) { continue }
        Assert-NoReparse $path
        if ((Get-VHD -Path $path).ParentPath -in $r.spec.template.parentDisks) { $path }
    })
    # Firmware can list the data disks before the system disk. Inspect only
    # owned template children and never attach a data disk for writing.
    if ($candidates.Count -gt 1) {
        $candidates = @(foreach ($path in $candidates) {
            if (Use-WindowsSystemVolume $path $true) { $path }
        })
    }
    if ($candidates.Count -ne 1) { throw 'hyperv_windows_boot_disk_ambiguous' }
    if (!(Use-WindowsSystemVolume $candidates[0] $false)) { throw 'hyperv_windows_system_volume_missing' }
    [IO.File]::WriteAllText($ready, $vm.Id.ToString())
}
