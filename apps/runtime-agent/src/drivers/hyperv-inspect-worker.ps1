# One read-only worker per provisioning attempt. This never invokes a guest or mutates a VM.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$nativePath=Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-local.ps1'
$inspect=[ScriptBlock]::Create([IO.File]::ReadAllText($nativePath))
$owner=$null
while($null -ne ($line=[Console]::In.ReadLine())){
 try {
  $request=$line | ConvertFrom-Json
  if($request.action -cne 'inspect' -or !$request.vmId){throw 'inspection_worker_requires_native_id'}
  $target=@($request.vmId,$request.owner,$request.directory,$request.specHash) -join '|'
  if($null -eq $owner){$owner=$target}
  if($target -cne $owner){throw 'inspection_worker_target_changed'}
  try {
   $result=& $inspect -Request $request
  }catch{
   # An authoritative inspection failure is unknown, not a broken worker pipe.
   $result='{"presence":"unknown","inventoryComplete":false,"directoryPresent":false,"reason":"native_inspection_unknown"}'
  }
  if($result -isnot [string]){throw 'inspection_worker_response_invalid'}
  [Console]::Out.WriteLine($result)
 }catch{
  exit 1
 }
}
