$ErrorActionPreference = 'Stop'
try {
  $edition = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').EditionID
  $service = Get-Service TermService -ErrorAction SilentlyContinue
  if ($edition -like 'Core*' -or -not $service) { exit 42 }
  $account = Get-LocalUser -Name $env:HITCHLET_DESKTOP_USER -ErrorAction SilentlyContinue
  if (-not $account -or $account.SID.Value -ne $env:HITCHLET_DESKTOP_PRINCIPAL -or
      $account.Description -ne "Hitchlet:$env:HITCHLET_DESKTOP_MARKER") { exit 43 }
  $settings = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
  $port = (Get-ItemProperty "$settings\WinStations\RDP-Tcp").PortNumber
  if ($env:HITCHLET_DESKTOP_ACTION -eq 'enable') {
    Set-LocalUser -SID $account.SID -Password (ConvertTo-SecureString $env:HITCHLET_DESKTOP_PASSWORD -AsPlainText -Force)
    Set-ItemProperty $settings fDenyTSConnections 0
    if ($service.StartType -eq 'Disabled') { Set-Service TermService -StartupType Manual }
    Start-Service TermService
    $rule = "Hitchlet-RemoteDesktop-$env:HITCHLET_DESKTOP_MARKER"
    if (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue) {
      Set-NetFirewallRule -Name $rule -Enabled True | Out-Null
      Get-NetFirewallRule -Name $rule | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -LocalPort $port | Out-Null
    } else {
      New-NetFirewallRule -Name $rule -DisplayName 'Hitchlet Remote Desktop' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -Service TermService | Out-Null
    }
  }
  if ((Get-ItemProperty $settings).fDenyTSConnections -eq 0 -and (Get-Service TermService).Status -eq 'Running') {
    [Console]::WriteLine($port)
  }
  exit 0
} catch { exit 44 }
