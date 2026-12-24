/** Uses account provenance to scope Windows cleanup to the recorded Controller grant. */
export const windowsOwnership = String.raw`
$state = Join-Path $env:ProgramData "Hitchlet"
$grants = Join-Path $state "authorizations"
New-Item -ItemType Directory -Force -Path $state | Out-Null
& icacls.exe $state /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Unable to protect Hitchlet ownership records" }
New-Item -ItemType Directory -Force -Path $grants | Out-Null
$manifest = Join-Path $state "ownership.json"
$grant = Join-Path $grants "$controllerId.pub"
$sshRoot = Join-Path $env:ProgramData "ssh"
$lockStream = [IO.File]::Open((Join-Path $state "ownership.lock"), "OpenOrCreate", "ReadWrite", "None")

function Save-Text([string]$Path, [string]$Text) {
  $temp = $Path + "." + [guid]::NewGuid().ToString() + ".tmp"
  try {
    [IO.File]::WriteAllText($temp, $Text)
    if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($temp, $Path, $null) }
    else { [IO.File]::Move($temp, $Path) }
  } finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
}
function Save-Account([string]$Principal) {
  Save-Text $manifest (@{
    installation = $identity; username = $script:username; principal = $Principal
    marker = $script:marker; createdBy = "hitchlet"
  } | ConvertTo-Json -Compress)
}
function Is-User([string]$Name) { $Name -match '^hitchlet(-[0-9]{1,10})?$' }
function Is-Key([string]$Key) { $Key -match '^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$' }
function Is-Marker([string]$Value) { $Value -match '^[a-fA-F0-9-]{36}$' }
function Read-Installation {
  if (Test-Path -LiteralPath $idFile) { return [IO.File]::ReadAllText($idFile).Trim() }
  if (Test-Path -LiteralPath $manifest) { return (Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).installation }
}
function Get-Owned([string]$Name, [string]$Principal, [string]$Marker) {
  if (!(Is-User $Name) -or !(Is-Marker $Marker) -or !$Principal) { return }
  $user = Get-LocalUser -Name $Name -ErrorAction SilentlyContinue
  if ($user -and $user.SID.Value -eq $Principal) { $user }
}
function Read-RetiredGrants {
  if (!$identity) { return "" }
  try { [string](Invoke-RestMethod -UseBasicParsing -Uri "$origin/v1/host-enrollments/retired-grants" -ContentType "text/plain" -Method Post -Body $identity -TimeoutSec 5) }
  catch { "" }
}
function Restore-ArchivedAccount([string]$History) {
  foreach ($line in ($History -split '\r?\n')) {
    $old = $line -split '\|',5
    if ($old.Count -eq 5 -and $old[1] -eq 'windows' -and (Get-Owned $old[0] $old[2] $old[3])) {
      $script:username = $old[0]; $script:marker = $old[3]
      Save-Account $old[2]
      return $true
    }
  }
  return $false
}
function Update-AuthorizedKeys([string]$File, [string]$Remove) {
  if (!(Test-Path -LiteralPath $File)) { return }
  if ((Test-Path -LiteralPath $File) -and ((Get-Item -LiteralPath $File).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Unexpected SSH authorization file type"
  }
  $lines = @(if (Test-Path -LiteralPath $File) { Get-Content -LiteralPath $File })
  $pattern = '(?:^|\s)' + [regex]::Escape($Remove) + '(?:\s|$)'
  $lines = @($lines | Where-Object { $_ -notmatch $pattern })
  Save-Text $File ($lines -join [Environment]::NewLine)
  & icacls.exe $File /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Unable to set SSH key ACL" }
}
function Remove-RetiredGrants([string]$History) {
  foreach ($line in ($History -split '\r?\n')) {
    $old = $line -split '\|',5
    if ($old.Count -ne 5 -or !(Is-Key $old[4]) -or ($old[1] -and $old[1] -ne 'windows')) { continue }
    $file = if (Is-Marker $old[3]) { "hitchlet-$($old[3])-authorized_keys" } else { "hitchlet_authorized_keys" }
    Update-AuthorizedKeys (Join-Path $sshRoot $file) $old[4]
    if ((Is-User $old[0]) -and (Is-Marker $old[3]) -and !(Get-Owned $old[0] $old[2] $old[3])) {
      Remove-AccountSshConfiguration $old[0] $old[3]
    }
    if ((Test-Path -LiteralPath $grant) -and [IO.File]::ReadAllText($grant).Trim() -eq $old[4]) { Remove-Item -LiteralPath $grant }
    Write-Host "Removed or already absent: retired SSH authorization."
  }
}
function Update-SshConfig([string]$Content) {
  $config = Join-Path $sshRoot "sshd_config"
  $temp = $config + "." + [guid]::NewGuid().ToString() + ".tmp"
  try {
    [IO.File]::WriteAllText($temp, $Content)
    & (Join-Path $env:WINDIR "System32\OpenSSH\sshd.exe") -t -f $temp
    if ($LASTEXITCODE -ne 0) { throw "New SSH configuration failed validation" }
    [IO.File]::Replace($temp,$config,$null)
  } finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
  if ((Get-Service sshd).Status -eq 'Running') {
    if ($automaticCleanup) { $script:restartSshdAfterCleanup = $true }
    else { Restart-Service sshd }
  }
}
function Remove-AccountSshConfiguration([string]$Name,[string]$OwnershipMarker) {
  $config = Join-Path $sshRoot "sshd_config"
  if (!(Test-Path -LiteralPath $config)) { return }
  $content = [IO.File]::ReadAllText($config)
  $nativeMarker = [regex]::Escape($OwnershipMarker)
  $nativeName = [regex]::Escape($Name)
  $pattern = '(?m)^# Begin Hitchlet ' + $nativeMarker + '\r?\nMatch User ' + $nativeName +
    '\r?\n    AuthorizedKeysFile __PROGRAMDATA__/ssh/hitchlet-' + $nativeMarker +
    '-authorized_keys\r?\n    PasswordAuthentication no\r?\n# End Hitchlet ' + $nativeMarker + '\r?(?:\n|$)'
  $updated = [regex]::Replace($content, $pattern, "")
  if ($updated -ne $content) { Update-SshConfig $updated }
}
function Remove-ManagedAccount {
  if (!(Test-Path -LiteralPath $manifest) -and !(Restore-ArchivedAccount $history)) {
    Write-Host "Account ownership unconfirmed; preserved local accounts."
    return
  }
  $saved = Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json
  $owned = Get-Owned $saved.username $saved.principal $saved.marker
  if (!$owned) { Write-Host "Account ownership unconfirmed; preserved the current account."; return }
  if (Get-ChildItem -LiteralPath $grants -Filter "*.pub") { Write-Host "Kept account because an SSH binding remains."; return }
  $auth = Join-Path $sshRoot "hitchlet-$($saved.marker)-authorized_keys"
  if ((Test-Path -LiteralPath $auth) -and (Get-Content -LiteralPath $auth | Where-Object { $_ -and $_ -notmatch '^\s*#' })) {
    Write-Host "Kept account because other SSH authorizations remain."
    return
  }
  $desktopRule = "Hitchlet-RemoteDesktop-$($saved.marker)"
  if (Get-NetFirewallRule -Name $desktopRule -ErrorAction SilentlyContinue) {
    Remove-NetFirewallRule -Name $desktopRule
  }
  Remove-AccountSshConfiguration $saved.username $saved.marker
  if (Test-Path -LiteralPath $auth) { Remove-Item -LiteralPath $auth }
  Remove-LocalUser -SID $owned.SID
  Remove-Item -LiteralPath $manifest
  Write-Host "Removed managed account $($saved.username)."
}
`;

export const windowsCleanup =
  String.raw`
$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run the command as an administrator." }
if (!(Test-Path (Join-Path $env:ProgramData "Hitchlet")) -and !$cleanupGrants) {
  Write-Host "No local ownership record. Use a targeted cleanup script for the retired device."
  exit 0
}
` +
  windowsOwnership +
  String.raw`
$idFile = Join-Path $state "identity"
$identity = Read-Installation
if ($cleanupIdentity -and $identity -and $cleanupIdentity -ne $identity) { Write-Host "This cleanup targets another installation."; exit 0 }
if (!$identity) { $identity = $cleanupIdentity }
$history = if ($cleanupGrants) { $cleanupGrants } else { Read-RetiredGrants }
if (!$history) { Write-Host "No retired SSH authorizations confirmed. Existing access was preserved."; exit 0 }
Remove-RetiredGrants $history
Remove-ManagedAccount
# A service restart can close the Controller's active SSH channel.
if ($script:restartSshdAfterCleanup) { Restart-Service sshd }
`;
