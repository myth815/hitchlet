param([Parameter(Mandatory)][string]$Asset)
$ErrorActionPreference = 'Stop'
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
$program = [ScriptBlock]::Create([IO.File]::ReadAllText($Asset))
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('hitchlet-guest-standby-' + [guid]::NewGuid())
$env:SystemRoot = Join-Path $fixtureRoot 'windows'
$env:ProgramData = Join-Path $fixtureRoot 'program'
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
$root = Join-Path $env:ProgramData 'Hitchlet'
$authorized = Join-Path $root 'authorized_keys'
$stateFile = Join-Path $root 'bootstrap-state.json'
$config = Join-Path $root 'sshd_config'
$keygen = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh-keygen.exe'
$sshd = Join-Path $env:SystemRoot 'System32\OpenSSH\sshd.exe'
$serviceState = 'Stopped'
$imageState = 'IMAGE_STATE_SPECIALIZE_RESEAL_TO_OOBE'
$startCalls = 0
$keygenCalls = 0
$failAuthorizationAcl = $false
$failReplacementAcl = $false
$replacementAclCalls = 0

function Assert-Lab([bool]$condition, [string]$message) {
    if (!$condition) { throw $message }
}
# Mock Windows account, service, ACL and listener effects. The asset still
# controls the real disposable files, staging state and exact replay behavior.
function Get-LocalUser { [pscustomobject]@{Enabled=$true;SID='workspace-sid'} }
function Get-ItemPropertyValue { $script:imageState }
function Get-Process {}
function Get-CimInstance { [pscustomobject]@{PathName='"' + $script:sshd + '" -f "' + $script:config + '"';State=$script:serviceState;ProcessId=77} }
function Get-NetTCPConnection { if ($script:serviceState -eq 'Running') { [pscustomobject]@{OwningProcess=77} } }
function Get-Acl {
    $acl = [pscustomobject]@{}
    $acl | Add-Member ScriptMethod SetAccessRuleProtection {}
    $acl | Add-Member ScriptMethod SetOwner {}
    $acl | Add-Member ScriptMethod AddAccessRule {}
    return $acl
}
function New-Object { return (Get-Acl) }
function Set-Acl([string]$LiteralPath) {
    if ($script:failAuthorizationAcl -and $LiteralPath -eq $script:authorized) {
        throw 'lab authorization ACL failure'
    }
    if ((Split-Path -Leaf $LiteralPath) -like 'key-*.tmp') {
        if ($script:failReplacementAcl) { throw 'lab replacement ACL failure' }
        $script:replacementAclCalls++
    }
}
function Set-Service {}
function Start-Service {
    Assert-Lab ((Get-Item -LiteralPath $script:authorized).Length -eq 0) 'client was authorized before publication'
    Assert-Lab ((Get-Content -LiteralPath $script:config) -contains 'AuthenticationMethods publickey') 'prepared listener did not require public key authentication'
    $script:startCalls++
    $script:serviceState = 'Running'
}
function Invoke-LabKeygen($t,$N,$f,[switch]$q) {
    $script:keygenCalls++
    [IO.File]::WriteAllText($f,'fixture host key')
    [IO.File]::WriteAllText($f+'.pub',$script:inputData.hostPublicKey)
    $global:LASTEXITCODE = 0
}
function Invoke-LabSshd { $global:LASTEXITCODE = 0 }
function Invoke-Guest([string]$mode,[string]$request,[string]$pin,[int]$budget=30000) {
    (& $program $mode $request $budget '' '' $true $pin) | ConvertFrom-Json
}

try {
    New-Item -ItemType Directory -Path (Split-Path -Parent $keygen),$env:ProgramData -Force | Out-Null
    [IO.File]::WriteAllText($keygen,'fixture')
    [IO.File]::WriteAllText($sshd,'fixture')
    Set-Alias -Name $keygen -Value Invoke-LabKeygen
    Set-Alias -Name $sshd -Value Invoke-LabSshd
    $standbyRequest = '{"guestOs":"windows","architecture":"amd64","account":"workspace"}'
    Assert-Lab ((Invoke-Guest 'standby' $standbyRequest '').status -ceq 'pending') 'prepared before first boot was complete'
    Assert-Lab (!(Test-Path -LiteralPath $stateFile)) 'pending setup wrote a journal'
    $imageState = 'IMAGE_STATE_COMPLETE'
    $failAuthorizationAcl = $true
    try {
        $null = Invoke-Guest 'standby' $standbyRequest ''
        throw 'preparation succeeded without authorization ACL'
    } catch {
        if ($_.Exception.Message -notmatch 'lab authorization ACL failure') { throw }
    }
    Assert-Lab ($startCalls -eq 0) 'preparation opened the listener without authorization ACL'
    Assert-Lab ((Invoke-Guest 'standby' $standbyRequest '').status -ceq 'used') 'interrupted preparation was reissued'
    Remove-Item -LiteralPath $root -Recurse -Force
    $keygenCalls = 0
    $failAuthorizationAcl = $false
    try {
        $null = Invoke-Guest 'standby' $standbyRequest '' 1
        throw 'preparation confirmed a listener after the observation budget'
    } catch {
        if ($_.Exception.Message -notmatch 'guest_standby_ssh_start_not_confirmed') { throw }
    }
    Assert-Lab ($startCalls -eq 1 -and $keygenCalls -eq 1) 'test did not interrupt after configuring and starting sshd'
    $initial = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    Assert-Lab ($initial.status -ceq 'preparing' -and !$initial.requestHash) 'interruption retained no unclaimed preparation'
    [IO.File]::WriteAllText($authorized, 'unexpected authorization')
    Assert-Lab ((Invoke-Guest 'standby' $standbyRequest '').status -ceq 'used') 'preparation accepted a preexisting authorized key'
    [IO.File]::WriteAllText($authorized, '')
    $prepared = Invoke-Guest 'standby' $standbyRequest ''
    Assert-Lab ($prepared.status -ceq 'prepared' -and $prepared.hostKeyFingerprint -ceq $initial.hostKeyFingerprint) 'interrupted setup did not finish with the original pin'
    Assert-Lab ((Invoke-Guest 'standby' $standbyRequest '').status -ceq 'used') 'lost preparation receipt allowed another initialization'
    $pin = $prepared.hostKeyFingerprint
    $requestJson = $inputData.request | ConvertTo-Json -Depth 12 -Compress
    Assert-Lab ((Invoke-Guest 'inspect' $requestJson $pin).status -ceq 'not_applied') 'an unused slot already applied a lease'
    try {
        $null = Invoke-Guest 'apply' $requestJson ('SHA256:' + ('A' * 43))
        throw 'unmatched pin accepted'
    } catch {
        if ($_.Exception.Message -notmatch 'guest_standby_identity_mismatch') { throw }
    }
    Assert-Lab ((Get-Item -LiteralPath $authorized).Length -eq 0) 'mismatched pin changed authorization'
    [IO.File]::WriteAllText($authorized, 'foreign authorized key fixture')
    Assert-Lab ((Invoke-Guest 'apply' $requestJson $pin).reason -ceq 'guest_standby_changed') 'unauthorized slot was accepted'
    Assert-Lab ([IO.File]::ReadAllText($authorized) -ceq 'foreign authorized key fixture') 'claim overwrote unexpected authorization'
    [IO.File]::WriteAllText($authorized, '')
    $failReplacementAcl = $true
    try {
        $null = Invoke-Guest 'apply' $requestJson $pin
        throw 'lease key was installed without a replacement ACL'
    } catch {
        if ($_.Exception.Message -notmatch 'lab replacement ACL failure') { throw }
    }
    Assert-Lab ((Get-Item -LiteralPath $authorized).Length -eq 0) 'failed ACL changed the live authorization'
    Assert-Lab ((Invoke-Guest 'inspect' $requestJson $pin).status -ceq 'not_applied') 'same lease cannot recover a temporary key publishing failure'
    $failReplacementAcl = $false
    $applied = Invoke-Guest 'apply' $requestJson $pin
    Assert-Lab ($applied.status -ceq 'applied' -and $applied.hostKeyFingerprint -ceq $pin) 'lease did not bind the original host key'
    Assert-Lab ($replacementAclCalls -eq 2) 'replacement key missed the explicit owner or workspace read access'
    Assert-Lab ([IO.File]::ReadAllText($authorized).Trim() -ceq $inputData.request.clientPublicKey) 'incorrect public key was bound'
    $interrupted = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    $interrupted.status = 'binding'
    $interrupted | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $stateFile -Encoding UTF8
    Assert-Lab ((Invoke-Guest 'inspect' $requestJson $pin).status -ceq 'not_applied') 'binding was reported complete before the durable commit'
    Assert-Lab ((Invoke-Guest 'apply' $requestJson $pin).status -ceq 'applied') 'exact existing key could not finish its original binding'
    Assert-Lab ($replacementAclCalls -eq 2) 'recovery needlessly replaced the same key'
    Assert-Lab ((Invoke-Guest 'inspect' $requestJson $pin).nonce -ceq $inputData.request.nonce) 'original persisted request cannot be recovered'
    $inputData.request.nonce = 'another-tenant-nonce'
    try {
        $null = Invoke-Guest 'apply' ($inputData.request | ConvertTo-Json -Depth 12 -Compress) $pin
        throw 'another request was accepted'
    } catch {
        if ($_.Exception.Message -notmatch 'guest_bootstrap_identity_changed') { throw }
    }
    Assert-Lab ($startCalls -eq 1 -and $keygenCalls -eq 1) 'tenant claim repeated guest infrastructure work'
    'guest standby verified'
} finally {
    Remove-Item -LiteralPath $fixtureRoot -Recurse -Force
}
