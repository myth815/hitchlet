# Only prepares one owned running standby and accepts one claimed guest binding.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$assets=Split-Path -Parent $hitchletProgram
$native=[ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path $assets 'hyperv-local.ps1')))
$slot=@{session=$null;credential=$null}
$prepareGuest={
 param([guid]$id,[pscredential]$credential,[scriptblock]$program,[object[]]$arguments)
 $slot.credential=$credential
 if($slot.session -and $slot.session.State -ne 'Opened'){
  Remove-PSSession -Session $slot.session -ErrorAction SilentlyContinue
  $slot.session=$null
 }
 if(!$slot.session){
  try{
   $slot.session=New-PSSession -VMId $id -Credential $credential -ErrorAction Stop
  }catch{
   Invoke-Command -VMId $id -Credential $credential -ScriptBlock $program -ArgumentList $arguments -ErrorAction Stop
   return
  }
 }
 Invoke-Command -Session $slot.session -ScriptBlock $program -ArgumentList $arguments -ErrorAction Stop
}
try{
 $line=[Console]::In.ReadLine()
 if($null -eq $line){return}
 $first=$line|ConvertFrom-Json
 if($first.phase -cne 'prepare' -or $first.native.action -cne 'standby' -or
    !$first.native.vmId -or !$first.native.windowsFirstBoot -or
    $first.native.saveStandby -or $first.native.spec.toolDisk){throw 'standby_guest_invalid_prepare'}
 $raw=& $native -Request $first.native -CallStandbyGuest $prepareGuest
 $prepared=$raw|ConvertFrom-Json
 if($prepared.status -cne 'prepared'){throw 'standby_guest_not_prepared'}
 $sessionOrigin=if($slot.session){'during_prepare'}else{'unavailable'}
 if(!$slot.session -and $slot.credential){
  # A single-use command may have reached the guest during initial boot
  # before a persistent runspace was available. Try once now that the
  # original guest preparation confirmed the listener and empty key file.
  try{
   $slot.session=New-PSSession -VMId ([guid]$first.native.vmId) -Credential $slot.credential -ErrorAction Stop
   $sessionOrigin='after_guest_ready'
   # Load the binding's read-only cmdlets in this runspace before a claim.
   # Binding itself rechecks the current live facts.
   $null=Invoke-Command -Session $slot.session -ErrorAction SilentlyContinue -ScriptBlock {
    $null=Get-CimInstance Win32_Service -Filter "Name='sshd'"
    $null=Get-LocalUser -Name workspace
    $null=Get-NetTCPConnection -State Listen -LocalPort 22 -ErrorAction SilentlyContinue
   }
  }catch{ }
 }
 $slot.credential=$null
 $retained=[bool]($slot.session -and $slot.session.State -eq 'Opened')
 if(!$retained){$sessionOrigin='unavailable'}
 [Console]::Out.WriteLine((@{prepared=$prepared;session=$sessionOrigin}|ConvertTo-Json -Compress -Depth 4))
 if(!$retained){return}

 $line=[Console]::In.ReadLine()
 if($null -eq $line){return}
 $second=$line|ConvertFrom-Json
 $command=$second.guest
 if($second.phase -cne 'apply' -or $command.mode -cne 'apply' -or
    $command.request.vmId -cne $first.native.vmId -or $command.request.identity.purpose -cne 'tenant' -or
    $command.request.account -cne 'workspace' -or $command.request.guestOs -cne 'windows' -or
    $command.request.architecture -cne 'amd64' -or $command.request.toolDisk -or
    !$command.firstBoot -or $command.expectedHostKeyFingerprint -or
    $command.standbyHostKeyFingerprint -cne $prepared.hostKeyFingerprint){throw 'standby_guest_invalid_claim'}
 if($slot.session.State -ne 'Opened'){
  [Console]::Out.WriteLine('{"standbySessionLost":true}')
  return
 }
 $guest=[ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path $assets 'hyperv-windows-guest.ps1')))
 $request=$command.request|ConvertTo-Json -Depth 12 -Compress
 $arguments=@('apply',$request,([int]$command.budgetMs),'','',$true,$prepared.hostKeyFingerprint)
 $result=@(Invoke-Command -Session $slot.session -ScriptBlock $guest -ArgumentList $arguments -ErrorAction Stop)
 if($result.Count -ne 1 -or $result[0] -isnot [string]){throw 'standby_guest_invalid_receipt'}
 # Close before publishing the result. A possibly dispatched bind is never replayed here.
 Remove-PSSession -Session $slot.session -ErrorAction Stop
 $slot.session=$null
 [Console]::Out.WriteLine($result[0])
}finally{
 if($slot.session){Remove-PSSession -Session $slot.session -ErrorAction SilentlyContinue}
}
