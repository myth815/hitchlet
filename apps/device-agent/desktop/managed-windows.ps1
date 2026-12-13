$ErrorActionPreference = 'Stop'
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$account = $request.account
$settings = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'

function Result($record) {
  [Console]::WriteLine((ConvertTo-Json -InputObject $record -Compress))
}

function OwnedUser {
  $user = Get-LocalUser -Name $account.username -ErrorAction SilentlyContinue
  if (-not $user -or $user.SID.Value -ne $account.principal -or $user.Description -ne "Hitchlet:$($account.marker)") {
    throw 'Managed desktop account changed'
  }
  return $user
}

switch ($request.action) {
  'list' {
    Result @(Get-LocalUser | Where-Object Name -Like 'hitchlet*' | ForEach-Object {
      @{Name=$_.Name; SID=$_.SID.Value; Description=$_.Description}
    })
  }
  'create' {
    if (Get-LocalUser -Name $account.username -ErrorAction SilentlyContinue) {
      throw 'Desktop account name is occupied'
    }
    $password = ConvertTo-SecureString $request.password -AsPlainText -Force
    New-LocalUser -Name $account.username -Description "Hitchlet:$($account.marker)" -Password $password -PasswordNeverExpires | Out-Null
  }
  'remove' {
    $user = OwnedUser
    $profile = Get-CimInstance -ClassName Win32_UserProfile -Filter "SID='$($user.SID.Value)'"
    if ($profile) {
      if ($profile.Loaded) { throw 'Managed desktop profile is still active' }
      Remove-CimInstance -InputObject $profile
    }
    Remove-LocalUser -SID $user.SID
  }
  'restore' {
    $path = Join-Path $request.directory 'desktop-rdp.json'
    if (-not (Test-Path -LiteralPath $path)) { break }
    $before = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
    if ($before.denied -ne 0 -and (Get-ItemProperty $settings).fDenyTSConnections -eq 0) {
      Set-ItemProperty $settings fDenyTSConnections $before.denied
    }
    $service = Get-Service TermService
    if (-not $before.running -and $service.Status -eq 'Running') {
      # This Windows RDP dependency could not have been running while TermService was stopped.
      $redirector = Get-Service UmRdpService -ErrorAction SilentlyContinue
      if ($redirector -and $redirector.Status -ne 'Stopped') { Stop-Service UmRdpService }
      Stop-Service TermService
    }
    if ($before.startType -eq 'Disabled' -and $service.StartType -eq 'Manual') {
      Set-Service TermService -StartupType Disabled
    }
    Remove-Item -LiteralPath $path
  }
  { $_ -in 'inspect','enable' } {
    $edition = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').EditionID
    $service = Get-Service TermService -ErrorAction SilentlyContinue
    if ($edition -like 'Core*' -or -not $service) {
      Result @{state='unsupported'; reason='windows_edition'}
      break
    }
    if ($request.action -eq 'inspect') {
      Result @{state='available'}
      break
    }
    $user = OwnedUser
    $group = Get-LocalGroup -SID 'S-1-5-32-555'
    if (-not (Get-LocalGroupMember -Group $group | Where-Object SID -eq $user.SID)) {
      Add-LocalGroupMember -Group $group -Member $user
    }
    $password = ConvertTo-SecureString $request.password -AsPlainText -Force
    Set-LocalUser -SID $user.SID -Password $password
    $denied = (Get-ItemProperty $settings).fDenyTSConnections
    if ($denied -ne 0 -or $service.Status -ne 'Running') {
      $path = Join-Path $request.directory 'desktop-rdp.json'
      if (-not (Test-Path -LiteralPath $path)) {
        @{denied=$denied; running=($service.Status -eq 'Running'); startType=[string]$service.StartType} |
          ConvertTo-Json -Compress | Set-Content -LiteralPath $path -Encoding Ascii
      }
      if ($denied -ne 0) { Set-ItemProperty $settings fDenyTSConnections 0 }
      if ($service.StartType -eq 'Disabled') { Set-Service TermService -StartupType Manual }
      if ($service.Status -ne 'Running') { Start-Service TermService }
    }
    Result @{state='ready'; port=(Get-ItemProperty "$settings\WinStations\RDP-Tcp").PortNumber}
  }
  default { throw 'Unknown managed desktop operation' }
}
