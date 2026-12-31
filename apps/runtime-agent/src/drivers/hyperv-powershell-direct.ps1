$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
    $inputCommand = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($inputCommand.mode -notin @('inspect', 'apply', 'rekey', 'interactive.inspect', 'interactive.apply')) { throw 'invalid_mode' }
    if ($inputCommand.request.guestOs -ne 'windows' -or $inputCommand.request.architecture -ne 'amd64') { throw 'invalid_platform' }
    $vmId = [Guid]$inputCommand.request.vmId
    $vm = Get-VM -Id $vmId -ErrorAction Stop
    if ($vm.State.ToString() -ne 'Running') { throw 'vm_not_running' }
    if ($inputCommand.mode -eq 'rekey') {
        $nics = @(Get-VMNetworkAdapter -VM $vm -ErrorAction Stop)
        if ($nics.Count -ne 1 -or $nics[0].SwitchName) { throw 'guest_rekey_network_not_isolated' }
    }
    # DPAPI-protected PSCredential created by the template owner or the allocation's first boot.
    $credential = Import-Clixml -LiteralPath $inputCommand.credentialFile
    if ($credential -isnot [System.Management.Automation.PSCredential]) { throw 'guest_credential_invalid' }
    if ($inputCommand.mode -eq 'rekey' -and $credential.GetNetworkCredential().UserName -ieq $inputCommand.request.account) {
        throw 'guest_rekey_requires_separate_bootstrap_account'
    }
    $interactive = $inputCommand.mode.StartsWith('interactive.')
    $asset = if ($interactive) { 'hyperv-windows-interactive.ps1' } else { 'hyperv-windows-guest.ps1' }
    $assets = Split-Path -Parent $hitchletProgram
    $program = [IO.File]::ReadAllText((Join-Path $assets $asset))
    $runner = [ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path $assets 'hyperv-guest-pwsh.ps1')))
    $newPassword = $null
    if ($inputCommand.mode -eq 'interactive.apply') {
        $newPassword = ConvertTo-SecureString -String $inputCommand.password -AsPlainText -Force
        $inputCommand.PSObject.Properties.Remove('password')
    }
    $mode = if ($interactive) { $inputCommand.mode.Substring(12) } else { $inputCommand.mode }
    $requestJson = $inputCommand.request | ConvertTo-Json -Depth 12 -Compress
    $guestArgument = $newPassword
    if (!$interactive -and $inputCommand.request.toolDisk.mode -eq 'read_only') {
        $digest = [string]$inputCommand.request.toolDisk.digest
        if ($digest -cnotmatch '^sha256:[0-9a-f]{64}$') { throw 'invalid_tool_disk' }
        $guestArgument = '\\' + $env:COMPUTERNAME + '\HitchletToolDisks\' + $digest.Substring(7) + '\disk.vhdx'
    }
    $arguments = @($mode, $requestJson, ([int]$inputCommand.budgetMs), $guestArgument)
    if (!$interactive) { $arguments += @($inputCommand.expectedHostKeyFingerprint, [bool]$inputCommand.firstBoot, $inputCommand.standbyHostKeyFingerprint) }
    $result = @(Invoke-Command -VMId $vmId -Credential $credential -ScriptBlock $runner -ArgumentList $program,$arguments -ErrorAction Stop)
    if ($result.Count -ne 1 -or $result[0] -isnot [string]) { throw 'guest_response_invalid' }
    [Console]::Out.WriteLine($result[0])
} catch {
    [Console]::Error.WriteLine('hyperv_guest_channel_failed')
    exit 1
}
