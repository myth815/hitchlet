# Internal fixed native actions. JSON stdin contains VM ownership/spec or bounded console input.
# This file never enables Hyper-V, changes a host switch/firewall or creates host accounts.
param([object]$Request,[scriptblock]$CallStandbyGuest)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
if($null -eq $Request){
 [Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
}
$r=if($null -ne $Request){$Request}else{[Console]::In.ReadToEnd() | ConvertFrom-Json}
if($r.spec.linuxBootstrap){. ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-nocloud.ps1'))))}
if($r.windowsFirstBoot){. ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-windows-first-boot.ps1'))))}
if($r.checkout -or $r.action -in @('checkout-source','checkout-seed')){. ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-checkout.ps1'))))}
if($r.action -notin @('facts','prepare','inspect','import','configure','start','shutdown','stop','remove','console','standby','retain-checkout','resume-checkout','mount-checkout','checkout-source','checkout-seed','connect-checkout')){throw 'hyperv_action_unsupported'}
function Full([string]$p){return [IO.Path]::GetFullPath($p).TrimEnd('\')}
function Check-ToolShare {
 $share=Get-SmbShare -Name 'HitchletToolDisks' -ErrorAction Stop
 if((Full $share.Path) -ine (Full $r.toolCache)){throw 'hyperv_tool_share_path_changed'}
 $allows=@(Get-SmbShareAccess -Name $share.Name | Where-Object AccessControlType -eq Allow)
 if(!$allows.Count -or @($allows | Where-Object AccessRight -ne Read).Count){throw 'hyperv_tool_share_requires_read_access_only'}
}
$available=$null -ne (Get-Command Get-VM -ErrorAction SilentlyContinue)
if($r.action -eq 'facts'){
 $facts=@{available=$available;hostArchitecture=[string]$env:PROCESSOR_ARCHITECTURE;implementedOperations=@('inspect','import','configure','start','stop','remove')}
 if($available){
  # A sealed cache can serve differencing leases even without a read-only SMB transport.
  try {Check-ToolShare; $facts.readOnlyToolShare=$true} catch {$facts.readOnlyToolShare=$false}
  $computer=Get-CimInstance Win32_ComputerSystem
  $module=Get-Module Hyper-V -ListAvailable | Sort-Object Version -Descending | Select-Object -First 1
  $facts.hostOS='windows';$facts.hostCpuCount=[int]$computer.NumberOfLogicalProcessors;$facts.hostMemoryBytes=[long]$computer.TotalPhysicalMemory;$facts.hyperVVersion=$module.Version.ToString()
  if($r.readSwitchInventory){try {$facts.switchNames=@(Get-VMSwitch -ErrorAction Stop | ForEach-Object {[string]$_.Name} | Where-Object {$_} | Sort-Object)} catch { }}
 }
 $facts | ConvertTo-Json -Depth 8 -Compress
 exit
}
if(!$available){throw 'hyperv_tools_unavailable'}
function Inside([string]$root,[string]$p){return (Full $p).StartsWith((Full $root)+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)}
function Assert-NoReparse([string]$path){
 $p=$path
 while($p){
  if(Test-Path -LiteralPath $p){if((Get-Item -LiteralPath $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'hyperv_reparse_path'}}
  $next=Split-Path -Parent $p;if($next -eq $p){break};$p=$next
 }
}
if($r.action -eq 'checkout-source'){
 Get-SealedCheckoutSystem $r.checkoutSource | ConvertTo-Json -Depth 8 -Compress
 exit
}
if($r.action -eq 'checkout-seed'){
 Get-CheckoutWorkspaceSeed $r.workspaceSeed | ConvertTo-Json -Depth 8 -Compress
 exit
}
$directory=Full $r.directory
$drivePath=$directory -match '^[A-Za-z]:\\'
$sharePath=$directory -match '^\\\\[^\\/:?*]+\\[^\\/:?*]+\\[^\\/]+' -and !$directory.StartsWith('\\?\') -and !$directory.StartsWith('\\.\')
if((!$drivePath -and !$sharePath) -or (Split-Path -Leaf $directory) -notmatch '^[a-f0-9]{64}$'){throw 'hyperv_directory_not_owned_root'}
if(!$r.owner.StartsWith('hitchlet/v1/'+(Split-Path -Leaf $directory))){throw 'hyperv_owner_key_mismatch'}
$marker=Join-Path $directory '.hitchlet-owner.json'
$importLock=Join-Path $directory '.hitchlet-import.lock'
function Assert-Tree([string]$path){
 Assert-NoReparse $path
 $pending=New-Object 'System.Collections.Generic.Stack[string]';$pending.Push($path)
 while($pending.Count){
  foreach($item in Get-ChildItem -LiteralPath $pending.Pop() -Force){
   if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'hyperv_owned_tree_reparse'}
   if($item.PSIsContainer){$pending.Push($item.FullName)}
  }
 }
}
function Read-Marker{
 Assert-NoReparse $marker
 $m=Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
 if($m.owner -cne $r.owner -or $m.specHash -cne $r.specHash){throw 'hyperv_directory_owner_mismatch'}
 return $m
}
function Write-Marker([string]$phase,[string]$vmId){
 $tmp=$marker+'.tmp';[IO.File]::WriteAllText($tmp,(@{owner=$r.owner;specHash=$r.specHash;phase=$phase;vmId=$vmId}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
 Move-Item -LiteralPath $tmp -Destination $marker -Force
}
function Is-AbandonedPreparation {
 if((Read-Marker).phase -cne 'preparing'){return $false}
 Assert-NoReparse $importLock
 try {$file=[IO.File]::Open($importLock,'Open','Read','None')} catch [IO.IOException] {return $false}
 try {return (Read-Marker).phase -ceq 'preparing'} finally {$file.Dispose()}
}
function Find-OwnedVm{
 # Query errors remain errors. A hidden/inaccessible known ID is never called absent.
 $all=@(Get-VM -ErrorAction Stop)
 if($r.vmId){
  $id=[Guid]::Parse([string]$r.vmId)
  $found=@($all | Where-Object {$_.Id -eq $id})
  $others=@($all | Where-Object {$_.Id -ne $id -and ((Inside $directory $_.ConfigurationLocation) -or $_.Notes -ceq $r.owner)})
  if($others.Count -gt 0){throw 'hyperv_untracked_vm_in_allocation_directory'}
  if($found.Count -eq 0){
   # Check the second inventory before treating a known GUID as absent.
   $systems=@(Get-CimInstance -Namespace 'root/virtualization/v2' -ClassName Msvm_ComputerSystem -Filter ("Name='"+$id.ToString()+"'") -ErrorAction Stop)
   if($systems.Count -gt 0){throw 'hyperv_known_vm_not_visible'}
  }
 }else{
  $found=@($all | Where-Object {(Inside $directory $_.ConfigurationLocation) -or $_.Notes -ceq $r.owner})
 }
 if($found.Count -gt 1){throw 'hyperv_native_identity_ambiguous'}
 if($found.Count -eq 0){return $null}
 return $found[0]
}
function Tool-Parent {
 $hash=[string]$r.spec.toolDisk.digest
 if($hash -cnotmatch '^sha256:[0-9a-f]{64}$'){throw 'hyperv_tool_digest_invalid'}
 return Join-Path (Join-Path $r.toolCache $hash.Substring(7)) 'disk.vhdx'
}
function Verify-Parent([string]$path) {
 Assert-NoReparse $path
 $v=Get-VHD -Path $path -ErrorAction Stop
 if($v.VhdFormat -ne 'VHDX' -or $v.VhdType -notin @('Fixed','Dynamic') -or $v.ParentPath){throw 'hyperv_standalone_parent_required'}
}
function Project-Paths {
 $project=$r.spec.project
 if(!$project){return $null}
 $runtime=[Guid]::Parse([string]$r.projectRuntime).ToString()
 $id=[Guid]::Parse([string]$project.disk.id).ToString()
 $consumer=[Guid]::Parse([string]$project.disk.consumerId).ToString()
 $version=[string]$project.disk.base.version
 if($version -cnotmatch '^sha256:[a-f0-9]{64}$'){throw 'hyperv_project_version_invalid'}
 $root=Full $project.storage.path
 $storage=Get-Item -LiteralPath $root -Force -ErrorAction Stop
 if(!$storage.PSIsContainer){throw 'hyperv_project_storage_invalid'}
 Assert-NoReparse $root
 $parent=Join-Path (Join-Path $r.toolCache $version.Substring(7)) 'disk.vhdx'
 $location=Join-Path (Join-Path (Join-Path $root '.hitchlet-project-disks') $runtime) $id
 Assert-NoReparse $location
 $definition=([ordered]@{runtime=$runtime;disk=$id;consumer=$consumer;version=$version;volume=[string]$project.disk.base.volumeId;revision=[string]$project.storage.revisionId;backing=[string]$project.storage.backingId}|ConvertTo-Json -Compress)
 return @{directory=$location;file=(Join-Path $location 'project.vhdx');parent=$parent;marker=(Join-Path $location 'base.json');loan=(Join-Path $location 'allocation.json');definition=$definition}
}
function Read-Project-Marker([string]$path){
 if(!(Test-Path -LiteralPath $path)){return $null}
 Assert-NoReparse $path
 $item=Get-Item -LiteralPath $path -Force -ErrorAction Stop
 if($item.PSIsContainer -or $item.Length -gt 4096){throw 'hyperv_project_marker_invalid'}
 return [IO.File]::ReadAllText($path)
}
function Write-Project-Marker([string]$path,[string]$value){
 $file=[IO.File]::Open($path,'CreateNew','Write','None')
 try{$data=[Text.UTF8Encoding]::new($false).GetBytes($value);$file.Write($data,0,$data.Length);$file.Flush($true)}
 finally{$file.Dispose()}
}
function Assert-Project-Attachment($drive,$project){
 if($drive.ControllerType -ne 'SCSI' -or $drive.ControllerNumber -ne 0 -or $drive.ControllerLocation -ne 62 -or
     (Full $drive.Path) -ine (Full $project.file) -or
     (Read-Project-Marker $project.marker) -cne $project.definition -or
     (Read-Project-Marker $project.loan) -cne $r.owner){throw 'hyperv_project_attachment_mismatch'}
 Assert-NoReparse $project.file
 return (Get-VHD -Path $project.file -ErrorAction Stop).ParentPath -ieq (Full $project.parent)
}
function Attach-Project($vm){
 $project=Project-Paths
 if(!$project){return}
 Verify-Parent $project.parent
 if(!((Get-Item -LiteralPath $project.parent -Force).Attributes -band [IO.FileAttributes]::ReadOnly)){throw 'hyperv_project_parent_writable'}
 $slot=@(Get-VMHardDiskDrive -VM $vm | Where-Object {$_.ControllerType -eq 'SCSI' -and $_.ControllerNumber -eq 0 -and $_.ControllerLocation -eq 62})
 if($slot.Count -and (Full $slot[0].Path) -ine (Full $project.file)){throw 'hyperv_project_slot_occupied'}
 $saved=$r.spec.project.disk.source -eq 'saved'
 if($saved -and !(Test-Path -LiteralPath $project.file -PathType Leaf)){throw 'hyperv_saved_project_disk_missing'}
 New-Item -ItemType Directory -Path $project.directory -Force -ErrorAction Stop | Out-Null
 Assert-NoReparse $project.directory
 $marker=Read-Project-Marker $project.marker
 $loan=Read-Project-Marker $project.loan
 Assert-NoReparse $project.file
 $hasFile=Test-Path -LiteralPath $project.file -PathType Leaf
 if(!$marker){
  if($saved -or @(Get-ChildItem -LiteralPath $project.directory -Force).Count){throw 'hyperv_project_marker_missing'}
  Write-Project-Marker $project.marker $project.definition
 }elseif($marker -cne $project.definition){throw 'hyperv_project_owner_changed'}
 if((!$saved -and $hasFile -and $loan -cne $r.owner) -or ($loan -and $loan -cne $r.owner)){throw 'hyperv_project_already_attached'}
 if(!$loan){Write-Project-Marker $project.loan $r.owner}
 if(!$hasFile){New-VHD -Path $project.file -ParentPath $project.parent -Differencing -ErrorAction Stop | Out-Null}
 Assert-NoReparse $project.file
 if((Get-VHD -Path $project.file -ErrorAction Stop).ParentPath -ine (Full $project.parent)){throw 'hyperv_project_parent_changed'}
 if(!$slot.Count){Add-VMHardDiskDrive -VM $vm -ControllerType SCSI -ControllerNumber 0 -ControllerLocation 62 -Path $project.file -ErrorAction Stop}
}
function Return-Project {
 $project=Project-Paths
 if(!$project -or !(Test-Path -LiteralPath $project.directory -PathType Container)){return}
 $marker=Read-Project-Marker $project.marker
 $loan=Read-Project-Marker $project.loan
 if($loan -ceq $r.owner -and $marker -cne $project.definition){throw 'hyperv_project_owner_changed'}
 if(($marker -and $marker -cne $project.definition) -or ($loan -and $loan -cne $r.owner)){return}
 $hasFile=Test-Path -LiteralPath $project.file -PathType Leaf
 if($hasFile -and !$loan){return}
 $disposition=$r.projectDisposition
 if(!$disposition){$disposition=$r.spec.project.disk.disposition}
 if($hasFile -and $disposition -eq 'save'){Remove-Item -LiteralPath $project.loan -ErrorAction Stop;return}
 Assert-NoReparse $project.file
 if($hasFile){Remove-Item -LiteralPath $project.file -Force -ErrorAction Stop}
 if($loan){Remove-Item -LiteralPath $project.loan -ErrorAction Stop}
 if($marker){Remove-Item -LiteralPath $project.marker -ErrorAction Stop}
 [IO.Directory]::Delete($project.directory)
}
function Vm-Observation($vm){
 $m=Read-Marker
 if($vm.Notes -cne $r.owner){
  # A crash can land between registration and setting Notes. Only the exact
  # planned GUID in the new marked directory can be adopted, while still off.
  if($m.phase -cne 'registering' -or $m.vmId -ine $vm.Id.ToString() -or [string]$vm.State -ne 'Off' -or !(Inside $directory $vm.ConfigurationLocation)){throw 'hyperv_vm_owner_not_confirmed'}
 }
 $drives=@(Get-VMHardDiskDrive -VM $vm -ErrorAction Stop)
 $toolAttached=$false
 $project=Project-Paths
 $projectAttached=$false
 $observedParents=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
 $expectedTool=Join-Path $directory 'tool.vhdx'
 $templateParents=@($r.spec.template.parentDisks | Where-Object {$_})
 $parentsByChild=@{}
 foreach($parent in $templateParents){
  $child=Join-Path (Join-Path $directory 'disks') (Split-Path -Leaf $parent)
  $parentsByChild[(Full $child)]=$parent
 }
 $paths=New-Object 'System.Collections.Generic.List[string]'
 $checkoutPaths=@{}
 if($r.checkout){foreach($slot in Get-CheckoutSlots){$checkoutPaths[(Get-CheckoutChild $slot)]=$slot}}
 foreach($drive in $drives){
  $disk=[string]$drive.Path
  if($project -and $disk -and (Full $disk) -ieq (Full $project.file)){
   $projectAttached=Assert-Project-Attachment $drive $project
   continue
  }
  if(!$disk -or !(Inside $directory $disk)){throw 'hyperv_attached_disk_outside_allocation'}
  if($checkoutPaths.ContainsKey((Full $disk))){
   Assert-NoReparse $disk
   $paths.Add($disk)
   continue
  }
  $isTool=$false
  $parent=$null
  $verifiedParent=$false
  $chain=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $current=$disk
  while($current){
   if(!(Inside $directory $current)){
    if(!$parent -or (Full $current) -ine (Full $parent)){throw 'hyperv_disk_parent_outside_allocation'}
    Assert-NoReparse $current
    # An unreadable or unsealed expected parent invalidates startup. The
    # marked VM and its attached lease-local files can still be reclaimed.
    try {
     if(!((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReadOnly)){break}
     if(!$isTool){Verify-Parent $current}
    } catch {break}
    $verifiedParent=$true
    break
   }
   Assert-NoReparse $current
   if(!$chain.Add((Full $current))){throw 'hyperv_disk_parent_cycle'}
   if((Full $current) -ieq (Full $expectedTool)){
    if($parent -or $r.spec.toolDisk.mode -ne 'differencing' -or $drive.ControllerType -ne 'SCSI' -or $drive.ControllerNumber -ne 0 -or $drive.ControllerLocation -ne 63){throw 'hyperv_tool_attachment_mismatch'}
    $isTool=$true
    $parent=Tool-Parent
   }elseif($parentsByChild.ContainsKey((Full $current))){
    if($parent){throw 'hyperv_template_disk_chain_mismatch'}
    $parent=$parentsByChild[(Full $current)]
   }
   if(!$paths.Contains($current)){$paths.Add($current)}
   try {$current=[string](Get-VHD -Path $current -ErrorAction Stop).ParentPath}
   catch {
    if(!$templateParents.Count -and !$isTool){throw}
    break
   }
  }
  if($verifiedParent -and !$isTool){$null=$observedParents.Add((Full $parent))}
  if($isTool -and $verifiedParent){$toolAttached=$true}
 }
 $disks=@($paths.ToArray())
 foreach($p in @($vm.ConfigurationLocation,$vm.SnapshotFileLocation,$vm.SmartPagingFilePath)+$disks){
  if($p -and !(Inside $directory $p)){throw 'hyperv_native_path_outside_allocation'}
  if($p){Assert-NoReparse $p}
 }
 $cpu=Get-VMProcessor -VM $vm -ErrorAction Stop
 $memory=Get-VMMemory -VM $vm -ErrorAction Stop
 $nics=@(Get-VMNetworkAdapter -VM $vm -ErrorAction Stop)
 $addresses=@($nics | ForEach-Object {$_.IPAddresses} | Where-Object {$_ -match '^\d{1,3}(\.\d{1,3}){3}$'})
 $state='other';if([string]$vm.State -eq 'Running'){$state='running'}elseif([string]$vm.State -eq 'Off'){$state='stopped'}
 $result=@{id=$vm.Id.ToString();owner=[string]$r.owner;directory=$directory;configurationPath=[string]$vm.ConfigurationLocation;diskPaths=$disks;cpus=[int]$cpu.Count;memoryMiB=[int64]($memory.Startup/1MB);dynamicMemory=[bool]$memory.DynamicMemoryEnabled;generation=[int]$vm.Generation;state=$state;switchNames=@($nics | ForEach-Object {[string]$_.SwitchName});dynamicMac=($nics.Count -eq 1 -and [bool]$nics[0].DynamicMacAddressEnabled);ipv4=$addresses}
 if($templateParents.Count){$result.templateParentsVerified=($observedParents.Count -eq $templateParents.Count -and $drives.Count -eq ($templateParents.Count+[int]$toolAttached+[int]$projectAttached))}
 if($r.checkout){
  try {$null=@(Get-CheckoutDrives $vm);$result.templateParentsVerified=$true}
  catch {$result.templateParentsVerified=$false}
 }
 if($toolAttached){$result.toolDisk=$r.spec.toolDisk}
 if($r.spec.linuxBootstrap){
  $public=if($r.checkoutHostPublicKey){$r.checkoutHostPublicKey}else{Read-NoCloudHostKey $vm}
  if($public){$result.linuxHostPublicKey=$public}
 }
 if($projectAttached){$result.projectVolumeId=[string]$r.spec.project.disk.base.volumeId}
 if($r.readGuestIdentity -eq $true -and $state -eq 'running'){
  $settings=@(Get-CimInstance -Namespace 'root/virtualization/v2' -ClassName Msvm_VirtualSystemSettingData -Filter ("VirtualSystemIdentifier='"+$vm.Id.ToString()+"' AND VirtualSystemType='Microsoft:Hyper-V:System:Realized'") -ErrorAction Stop)
  if($settings.Count -ne 1){throw 'hyperv_smbios_identity_unavailable'}
  $result.biosUuid=([guid]$settings[0].BIOSGUID).ToString()
  if($nics.Count -eq 1 -and [string]$nics[0].MacAddress -match '^[A-Fa-f0-9]{12}$'){$result.ethernetMac=$nics[0].MacAddress.ToLowerInvariant()}
 }
 return @{presence='present';inventoryComplete=$true;directoryPresent=$true;vm=$result}
}
function Observe{
 $vm=Find-OwnedVm
 if($vm){return Vm-Observation $vm}
 if(Test-Path -LiteralPath $directory){
  if((Test-Path -LiteralPath $marker) -or !(($r.vmId) -and @(Get-ChildItem -LiteralPath $directory -Force).Count -eq 0)){$null=Read-Marker}
  if(!$r.vmId -and (Is-AbandonedPreparation)){return @{presence='unknown';inventoryComplete=$true;directoryPresent=$true;reason='import_preparation_abandoned'}}
  return @{presence='unknown';inventoryComplete=$true;directoryPresent=$true;reason='owned_files_remain'}
 }
 $project=Project-Paths
 if($project -and (Read-Project-Marker $project.loan) -ceq $r.owner){
  if((Read-Project-Marker $project.marker) -cne $project.definition){throw 'hyperv_project_owner_changed'}
  return @{presence='unknown';inventoryComplete=$true;directoryPresent=$true;reason='owned_files_remain'}
 }
 if($r.verifyOwnedAbsence -eq $true){
  $null=Get-Item -LiteralPath ([IO.Path]::GetPathRoot($directory)) -Force -ErrorAction Stop
  Assert-NoReparse $directory
 }
 return @{presence='absent';inventoryComplete=$true;directoryPresent=$false}
}
function Get-OwnedVm{
 $vm=Find-OwnedVm
 if(!$vm){return $null}
 $null=Vm-Observation $vm
 return $vm
}
function Check-Template{
 if($env:PROCESSOR_ARCHITECTURE -ne 'AMD64'){throw 'hyperv_native_amd64_required'}
 if(!$r.spec -or $r.spec.template.configPath -notmatch '\.vmcx$'){throw 'hyperv_template_invalid'}
 if((Get-FileHash -LiteralPath $r.spec.template.configPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $r.spec.template.configSha256){throw 'hyperv_template_config_changed'}
 if($r.spec.linuxBootstrap){
  $root=Split-Path -Parent (Split-Path -Parent $r.spec.template.configPath)
  $disk=@(Get-ChildItem -LiteralPath $root -Recurse -File -Filter '*.vhdx')
  if($disk.Count -ne 1){throw 'hyperv_linux_root_disk_required'}
  $script:linuxSource=$disk[0].FullName
  Verify-Parent $script:linuxSource
 }
 $names=@{}
 foreach($p in $r.spec.template.parentDisks){
  Verify-Parent $p
  if(!((Get-Item -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReadOnly)){throw 'hyperv_template_parent_writable'}
  $name=Split-Path -Leaf $p
  if($names.ContainsKey($name)){throw 'hyperv_ambiguous_template_disk'}
  $names[$name]=$true
 }
 if($r.checkout){
  if($r.spec.project -or $r.spec.template.generation -ne 2 -or
     (!$r.spec.linuxBootstrap -and $r.spec.template.parentDisks.Count -ne 1)){throw 'hyperv_checkout_template_system_mismatch'}
  $templateDisk=if($r.spec.linuxBootstrap){$script:linuxSource}else{$r.spec.template.parentDisks[0]}
  $base=$r.checkout.system.layers[0]
  if($r.action -eq 'prepare' -and (Full $templateDisk) -ine (Full $base.path) -and (Get-CheckoutDigest $templateDisk) -cne $base.digest){
   throw 'hyperv_checkout_template_system_mismatch'
  }
 }
 if($r.checkout){
  foreach($slot in $r.checkout.workspaces | Where-Object initializeFilesystem -eq 'ext4'){
   if(!$r.spec.linuxBootstrap -or !$r.spec.engineStorage -or $slot.layers.Count -ne 1){throw 'hyperv_checkout_seed_provenance_invalid'}
   $vhd=Get-VHD -Path $slot.layers[0].path -ErrorAction Stop
   $seedRoot=Join-Path (Join-Path (Join-Path (Full $r.spec.engineStorage.path) '.hitchlet-checkout-seeds') 'linux') ([string]$vhd.Size)
   if((Full $slot.layers[0].path) -ine (Join-Path $seedRoot 'disk.vhdx')){throw 'hyperv_checkout_seed_provenance_invalid'}
   $seed=Read-CheckoutRecord (Join-Path $seedRoot 'seal.json')
   if(!$seed -or $seed.guestOs -ne 'linux' -or $seed.logicalBytes -ne $vhd.Size -or
      $seed.layer.digest -cne $slot.layers[0].digest -or $seed.layer.dataWriteGuid -ine $slot.layers[0].dataWriteGuid){
    throw 'hyperv_checkout_seed_provenance_invalid'
   }
  }
 }
 if($r.spec.toolDisk){
  $parent=Tool-Parent
  Assert-NoReparse $parent
  if(!((Get-Item -LiteralPath $parent).Attributes -band [IO.FileAttributes]::ReadOnly)){throw 'hyperv_tool_cache_writable'}
  if($r.spec.toolDisk.mode -eq 'read_only'){Check-ToolShare}
 }
 if($r.spec.resources.cpus -lt 1 -or $r.spec.resources.memoryMiB -lt 512){throw 'hyperv_resources_invalid'}
 if(@(Get-VMSwitch -ErrorAction Stop | Where-Object {$_.Name -ceq $r.spec.switchName}).Count -ne 1){throw 'hyperv_existing_switch_unavailable'}
}
Assert-NoReparse $directory
if($r.checkout){Assert-CheckoutCustody}
$retainedWindows=$r.spec.template.guestOs -eq 'windows' -and $r.checkout.system.source -eq 'version' -and !$r.checkoutCustody
if($r.checkout -and (Test-Path -LiteralPath (Get-CheckoutReturnMarker))){
 if($r.action -in @('configure','start','shutdown','stop','console','mount-checkout','connect-checkout') -or ($r.action -eq 'remove' -and !$r.checkoutStorageAccepted)){
  throw 'hyperv_checkout_return_fenced'
 }
}
if($r.action -eq 'prepare'){
 Check-Template
 if(!(Test-Path -LiteralPath (Split-Path -Parent $directory))){throw 'hyperv_work_root_missing'}
 @{prepared=$true}|ConvertTo-Json -Compress;exit
}
if($r.action -eq 'import'){
 $before=Observe
 if($before.presence -ne 'absent'){throw 'hyperv_import_must_not_repeat'}
 try {Check-Template} catch {@{failedBeforeRegistration=$true}|ConvertTo-Json -Compress;exit}
 New-Item -ItemType Directory -Path $directory | Out-Null
 $guard=[IO.File]::Open($importLock,'CreateNew','ReadWrite','None')
 Write-Marker 'preparing'
 $import=@{Path=$r.spec.template.configPath;Copy=$true;GenerateNewId=$true;VirtualMachinePath=(Join-Path $directory 'vm');VhdDestinationPath=(Join-Path $directory 'disks');SnapshotFilePath=(Join-Path $directory 'checkpoints');SmartPagingFilePath=(Join-Path $directory 'paging')}
 try {
  if($r.checkout -and $r.spec.linuxBootstrap){
   Confirm-CheckoutParents
   $linuxSource=New-CheckoutChild $r.checkout.system
   Write-Marker 'registering'
  }elseif($r.spec.template.parentDisks){
   $staging=Join-Path $directory 'import-source'
   $children=Join-Path $directory 'disks'
   New-Item -ItemType Directory -Path $staging | Out-Null
   New-Item -ItemType Directory -Path $children | Out-Null
   foreach($parent in $r.spec.template.parentDisks){
    $name=Split-Path -Leaf $parent
    $v=Get-VHD -Path $parent -ErrorAction Stop
    # Import-VM may copy a complete VHD chain. Its sources are therefore
    # empty standalone disks; the prepared lease children never enter -Copy.
    New-VHD -Path (Join-Path $staging $name) -Dynamic -SizeBytes $v.Size -LogicalSectorSizeBytes $v.LogicalSectorSize -PhysicalSectorSizeBytes $v.PhysicalSectorSize -ErrorAction Stop | Out-Null
    if(!$r.checkout){New-VHD -Path (Join-Path $children $name) -ParentPath $parent -Differencing -ErrorAction Stop | Out-Null}
   }
   $import.VhdSourcePath=$staging
   $import.VhdDestinationPath=Join-Path $directory 'import-disks'
   $report=Compare-VM @import -ErrorAction Stop
   $missingSwitches=@($report.Incompatibilities | Where-Object MessageId -eq 33012)
   if($missingSwitches.Count){
    foreach($issue in $missingSwitches){Disconnect-VMNetworkAdapter -VMNetworkAdapter $issue.Source -ErrorAction Stop}
    $updated=Compare-VM -CompatibilityReport $report -ErrorAction Stop
    if($updated){$report=$updated}
   }
   if(!$report -or @($report.Incompatibilities | Where-Object {$_}).Count){throw 'hyperv_template_incompatible'}
   if(@(Get-VMDvdDrive -VM $report.VM | Where-Object Path).Count){throw 'hyperv_template_external_media'}
   $plannedId=[Guid]::Parse([string]$report.VM.Id)
   if($plannedId -eq [Guid]::Empty -or @(Get-VM | Where-Object Id -eq $plannedId).Count){throw 'hyperv_import_identity_changed'}
   $pendingDisks=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
   foreach($parent in $r.spec.template.parentDisks){$null=$pendingDisks.Add((Split-Path -Leaf $parent))}
   foreach($drive in Get-VMHardDiskDrive -VM $report.VM -ErrorAction Stop){
    if(!$drive.Path -or !$pendingDisks.Remove((Split-Path -Leaf $drive.Path))){throw 'hyperv_template_drive_set_changed'}
   }
   if($pendingDisks.Count){throw 'hyperv_template_drive_set_changed'}
   # A host restart between import and configure must not boot placeholder disks.
   $planned=Set-VM -VM $report.VM -AutomaticStartAction Nothing -Notes $r.owner -Passthru -ErrorAction Stop
   if($planned.Id -ne $plannedId -or $planned.Notes -cne $r.owner -or [string]$planned.AutomaticStartAction -ne 'Nothing'){throw 'hyperv_import_plan_changed'}
   Write-Marker 'registering' $plannedId.ToString()
   $import=@{CompatibilityReport=$report}
  }else{Write-Marker 'registering'}
 } catch {
  # No VM registration was attempted. Only this new, marked staging tree exists.
  $guard.Dispose()
  $null=Read-Marker
  Assert-Tree $directory
  if(Find-OwnedVm){throw 'hyperv_preimport_ownership_changed'}
  Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction Stop
  @{failedBeforeRegistration=$true}|ConvertTo-Json -Compress;exit
 }
 $guard.Dispose()
 if($r.spec.linuxBootstrap){
  $vm=New-LinuxVm $linuxSource
 }else{
  $vm=Import-VM @import -Confirm:$false -ErrorAction Stop
 }
 $r.vmId=$vm.Id.ToString()
 # Persist native ownership before resource/network configuration or guest start.
 Set-VM -VM $vm -Notes $r.owner -ErrorAction Stop
 Write-Marker 'owned'
}
if($r.action -eq 'configure'){
 $vm=Get-OwnedVm;if(!$vm -or [string]$vm.State -ne 'Off'){throw 'hyperv_configuration_requires_owned_stopped_vm'}
 Check-Template
 $nics=@(Get-VMNetworkAdapter -VM $vm -ErrorAction Stop);if($nics.Count -ne 1){throw 'hyperv_single_nic_required'}
 Set-VM -VM $vm -Notes $r.owner -AutomaticStartAction Nothing -ErrorAction Stop
 if($r.readGuestIdentity -eq $true -or $r.spec.template.parentDisks -or $r.spec.toolDisk -or $r.spec.project){Set-VM -VM $vm -AutomaticCheckpointsEnabled $false -ErrorAction Stop}
 if($r.checkout){
  Set-CheckoutDrives $vm ([bool]$r.spec.linuxBootstrap)
  foreach($temporary in @((Join-Path $directory 'import-disks'),(Join-Path $directory 'import-source'))){
   if(Test-Path -LiteralPath $temporary){Assert-Tree $temporary;Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction Stop}
  }
 }elseif($r.spec.template.parentDisks){
  $placeholders=Join-Path $directory 'import-disks'
  foreach($disk in Get-VMHardDiskDrive -VM $vm -ErrorAction Stop){
   if(Inside $placeholders $disk.Path){
    $name=Split-Path -Leaf $disk.Path
    $parent=@($r.spec.template.parentDisks | Where-Object {(Split-Path -Leaf $_) -ieq $name})
    $child=Join-Path (Join-Path $directory 'disks') $name
    Assert-NoReparse $child
    if($parent.Count -ne 1 -or (Get-VHD -Path $child -ErrorAction Stop).ParentPath -ine $parent[0]){throw 'hyperv_template_child_mismatch'}
    Set-VMHardDiskDrive -VMHardDiskDrive $disk -Path $child -ErrorAction Stop
   }
  }
  if(!(Vm-Observation $vm).vm.templateParentsVerified){throw 'hyperv_template_children_unconfirmed'}
  foreach($temporary in @($placeholders,(Join-Path $directory 'import-source'))){
   if(Test-Path -LiteralPath $temporary){Assert-Tree $temporary;Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction Stop}
  }
 }
 if($r.spec.toolDisk.mode -eq 'differencing'){
  $parent=Tool-Parent
  $child=Join-Path $directory 'tool.vhdx'
  $slot=@(Get-VMHardDiskDrive -VM $vm | Where-Object {$_.ControllerType -eq 'SCSI' -and $_.ControllerNumber -eq 0 -and $_.ControllerLocation -eq 63})
  if($slot.Count -and $slot[0].Path -ine $child -and !(Vm-Observation $vm).vm.toolDisk){throw 'hyperv_tool_slot_occupied'}
  if(!(Test-Path -LiteralPath $child)){New-VHD -Path $child -ParentPath $parent -Differencing | Out-Null}
  Assert-NoReparse $child
  if((Get-VHD -Path $child).ParentPath -ine $parent){throw 'hyperv_tool_parent_changed'}
  if(!$slot.Count){Add-VMHardDiskDrive -VM $vm -ControllerType SCSI -ControllerNumber 0 -ControllerLocation 63 -Path $child -ErrorAction Stop}
 }
 Attach-Project $vm
 Set-VMProcessor -VM $vm -Count $r.spec.resources.cpus -ErrorAction Stop
 Set-VMMemory -VM $vm -DynamicMemoryEnabled $false -StartupBytes ([int64]$r.spec.resources.memoryMiB*1MB) -ErrorAction Stop
 Set-VMNetworkAdapter -VMNetworkAdapter $nics[0] -DynamicMacAddress -ErrorAction Stop
 if($retainedWindows -and !$r.checkoutNetworkAuthorized){
  if($nics[0].SwitchName){Disconnect-VMNetworkAdapter -VMNetworkAdapter $nics[0] -ErrorAction Stop}
 }else{Connect-VMNetworkAdapter -VMNetworkAdapter $nics[0] -SwitchName $r.spec.switchName -ErrorAction Stop}
 if($r.spec.linuxBootstrap){New-NoCloudMedia $vm}
 if($r.windowsFirstBoot){Initialize-WindowsClone $vm}
 Write-Marker 'owned'
}
if($r.action -eq 'standby'){
 $vm=Get-OwnedVm
 if(!$vm -or !$r.windowsFirstBoot -or $vm.State -ne 'Running'){throw 'hyperv_standby_unavailable'}
 $credential=Import-Clixml -LiteralPath (Join-Path $directory '.hitchlet-guest.xml')
 $assets=Split-Path -Parent $hitchletProgram
 $guestProgram=[IO.File]::ReadAllText((Join-Path $assets 'hyperv-windows-guest.ps1'))
 $runner=[ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path $assets 'hyperv-guest-pwsh.ps1')))
 $standbyRequest=@{guestOs='windows';architecture='amd64';account='workspace'}|ConvertTo-Json -Compress
 $until=[datetime]::UtcNow.AddMinutes(5)
 do {
  try {
   $arguments=@('standby',$standbyRequest,30000,'','',$true,'')
   $result=if($CallStandbyGuest){@(& $CallStandbyGuest $vm.Id $credential $guestProgram $arguments)}
      else{@(Invoke-Command -VMId $vm.Id -Credential $credential -ErrorAction Stop -ScriptBlock $runner -ArgumentList $guestProgram,$arguments)}
   $result=@($result)
   if($result.Count -ne 1 -or $result[0] -isnot [string]){throw 'hyperv_standby_guest_response_invalid'}
   $prepared=$result[0]|ConvertFrom-Json
  } catch {$prepared=$null}
  if($prepared.status -ceq 'used'){throw 'hyperv_standby_guest_already_used'}
  if($prepared.status -ceq 'prepared' -and $prepared.hostKeyFingerprint -cmatch '^SHA256:[A-Za-z0-9+/]{43}$'){break}
  Start-Sleep -Seconds 2
 }while([datetime]::UtcNow -lt $until)
 if($prepared.status -cne 'prepared' -or $prepared.hostKeyFingerprint -cnotmatch '^SHA256:[A-Za-z0-9+/]{43}$'){throw 'hyperv_standby_guest_not_ready'}
 if($r.saveStandby){Save-VM -VM $vm -ErrorAction Stop
  if((Get-VM -Id $vm.Id).State -ne 'Saved'){throw 'hyperv_standby_save_unconfirmed'}
 }
 @{status='prepared';hostKeyFingerprint=$prepared.hostKeyFingerprint}|ConvertTo-Json -Compress;return
}
if($r.action -eq 'start'){
 $vm=Find-OwnedVm;if(!$vm){throw 'hyperv_vm_missing'}
 $native=(Vm-Observation $vm).vm
 if($retainedWindows -and !$r.checkoutNetworkAuthorized -and ($native.switchNames.Count -ne 1 -or $native.switchNames[0])){throw 'hyperv_checkout_windows_network_not_isolated'}
 if($r.spec.linuxBootstrap -and !$native.linuxHostPublicKey){throw 'hyperv_nocloud_media_unconfirmed'}
 if(($r.spec.template.parentDisks -or $r.checkout) -and !$native.templateParentsVerified){throw 'hyperv_template_children_unconfirmed'}
 if($r.spec.toolDisk.mode -eq 'differencing' -and !$native.toolDisk){throw 'hyperv_tool_child_unconfirmed'}
 if($r.windowsFirstBoot -and !(Test-Path -LiteralPath (Join-Path $directory '.hitchlet-first-boot'))){throw 'hyperv_windows_setup_unconfirmed'}
 if($r.spec.project -and !$native.projectVolumeId){throw 'hyperv_project_child_unconfirmed'}
 if([string]$vm.State -ne 'Running'){Start-VM -VM $vm -ErrorAction Stop | Out-Null}
}
if($r.action -eq 'connect-checkout'){
 $vm=Get-OwnedVm
 if(!$retainedWindows -or !$r.checkoutNetworkAuthorized -or !$vm -or [string]$vm.State -ne 'Running'){throw 'hyperv_checkout_windows_network_unauthorized'}
 $nics=@(Get-VMNetworkAdapter -VM $vm -ErrorAction Stop)
 if($nics.Count -ne 1 -or ($nics[0].SwitchName -and $nics[0].SwitchName -cne $r.spec.switchName)){throw 'hyperv_checkout_windows_network_changed'}
 if(!$nics[0].SwitchName){Connect-VMNetworkAdapter -VMNetworkAdapter $nics[0] -SwitchName $r.spec.switchName -ErrorAction Stop}
}
if($r.action -eq 'retain-checkout'){
 if(!$r.checkout -or !$r.retention){throw 'hyperv_checkout_return_missing'}
 $guard=Open-CheckoutMutationLock
 try {
  Assert-CheckoutCustody
  $vm=Get-OwnedVm
  if(!$vm){throw 'hyperv_checkout_return_vm_missing'}
  Stage-CheckoutReturn $vm | ConvertTo-Json -Depth 18 -Compress
 } finally {$guard.Dispose()}
 return
}
if($r.action -eq 'mount-checkout'){
 $vm=Get-OwnedVm
 if(!$r.checkout -or !$vm){throw 'hyperv_workspace_mount_vm_missing'}
 Mount-WindowsCheckout $vm
 return
}
if($r.action -eq 'resume-checkout'){
 if(!$r.checkout -or !$r.retention -or !$r.checkoutResume){throw 'hyperv_checkout_execution_missing'}
 $guard=Open-CheckoutMutationLock
 try {
  Assert-CheckoutCustody
  $vm=Get-OwnedVm
  if(!$vm){throw 'hyperv_checkout_execution_missing'}
  Restore-CheckoutExecution $vm | ConvertTo-Json -Depth 18 -Compress
 } finally {$guard.Dispose()}
 return
}
if($r.action -eq 'shutdown'){
 $vm=Get-OwnedVm;if(!$vm){throw 'hyperv_vm_missing'}
 if([string]$vm.State -eq 'Running'){Stop-VM -VM $vm -Confirm:$false -ErrorAction Stop | Out-Null}
}
if($r.action -in @('stop','remove')){
 $vm=Get-OwnedVm
 if($vm -and $r.orphanedFilesOnly -eq $true){throw 'hyperv_orphaned_vm_still_present'}
 if($r.orphanedFilesOnly -eq $true -and !$r.vmId -and !(Is-AbandonedPreparation)){throw 'hyperv_import_still_active_or_submitted'}
 if($vm -and [string]$vm.State -ne 'Off'){
  if($r.checkoutStorageAccepted -and [string]$vm.State -eq 'Saved'){Remove-VMSavedState -VM $vm -Confirm:$false -ErrorAction Stop}
  elseif($r.checkout -and $r.action -eq 'stop'){Stop-VM -VM $vm -Confirm:$false -ErrorAction Stop | Out-Null}
  elseif($r.spec.project -and $r.projectGuestReady -eq $true -and $r.projectDisposition -eq 'save'){Stop-VM -VM $vm -Confirm:$false -ErrorAction Stop | Out-Null}
  else{Stop-VM -VM $vm -TurnOff -Confirm:$false -ErrorAction Stop | Out-Null}
  $vm=Get-OwnedVm
  if(!$vm -or [string]$vm.State -ne 'Off'){throw 'hyperv_stop_not_confirmed'}
 }
 if($r.action -eq 'remove'){
  if($vm){
   $vm=Get-OwnedVm;if([string]$vm.State -ne 'Off'){throw 'hyperv_stop_not_confirmed'}
   Remove-VM -VM $vm -Force -Confirm:$false -ErrorAction Stop
  }
  if(Find-OwnedVm){throw 'hyperv_vm_still_present'}
  Return-Project
  # Remove-VM does not delete VHDX. Only the exact marked allocation tree is removed.
  if(Test-Path -LiteralPath $directory){
   if($r.windowsFirstBoot -and (Test-Path -LiteralPath (Join-Path $directory 'windows-setup'))){$null=Read-Marker;Clear-WindowsSetupMount}
   Assert-Tree $directory
   $children=@(Get-ChildItem -LiteralPath $directory -Force)
   if($children.Count -gt 0){
    $null=Read-Marker
    # Keep the ownership marker through any busy-file/partial deletion failure.
    foreach($item in $children){if($item.FullName -ine $marker){Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction Stop}}
    Remove-Item -LiteralPath $marker -Force -ErrorAction Stop
   }elseif(!$r.vmId){throw 'hyperv_empty_directory_identity_unknown'}
   [IO.Directory]::Delete($directory)
  }
 }
}
function Normalize-Rgb565Thumbnail([byte[]]$imageData,[int]$width,[int]$height){
 $expected=2*$width*$height
 if($imageData.Length -eq $expected){return ,$imageData}
 if($imageData.Length -ne ($expected+4)){throw 'console_frame_length'}
 # Some hosts prefix the pixel buffer with its total length in big-endian order.
 [long]$declared=([long]$imageData[0]*16777216)+([long]$imageData[1]*65536)+([long]$imageData[2]*256)+[long]$imageData[3]
 if($declared -ne $imageData.Length){throw 'console_frame_length'}
 [byte[]]$pixels=New-Object byte[] $expected
 [Array]::Copy($imageData,4,$pixels,0,$expected)
 return ,$pixels
}
if($r.action -eq 'console'){
 $vm=Get-OwnedVm
 if(!$vm -or [string]$vm.State -ne 'Running'){throw 'console_owned_running_vm_required'}
 $namespace='root/virtualization/v2'
 $system=@(Get-CimInstance -Namespace $namespace -ClassName Msvm_ComputerSystem -Filter ("Name='"+$vm.Id.ToString()+"'"))
 if($system.Count -ne 1){throw 'console_vm_identity_unknown'}
 $kind=[string]$r.console.kind
 if($kind -eq 'access'){
  $null=Get-CimClass -Namespace $namespace -ClassName Msvm_Keyboard
  $null=Get-CimClass -Namespace $namespace -ClassName Msvm_VirtualSystemManagementService
  @{status='available'}|ConvertTo-Json -Compress;exit
 }
 if($kind -eq 'frame'){
  $width=[int]$r.console.width;$height=[int]$r.console.height
  if($width -lt 16 -or $width -gt 1024 -or $height -lt 16 -or $height -gt 768){throw 'console_frame_bounds'}
  $settings=@(Get-CimAssociatedInstance -InputObject $system[0] -Association Msvm_SettingsDefineState -ResultClassName Msvm_VirtualSystemSettingData)
  $manager=@(Get-CimInstance -Namespace $namespace -ClassName Msvm_VirtualSystemManagementService)
  if($settings.Count -ne 1 -or $manager.Count -ne 1){throw 'console_setting_ambiguous'}
  $out=Invoke-CimMethod -InputObject $manager[0] -MethodName GetVirtualSystemThumbnailImage -Arguments @{
   TargetSystem=$settings[0];WidthPixels=[UInt16]$width;HeightPixels=[UInt16]$height
  }
  if([UInt32]$out.ReturnValue -ne 0){throw 'console_frame_not_completed'}
  [byte[]]$pixels=Normalize-Rgb565Thumbnail ([byte[]]$out.ImageData) $width $height
  @{status='captured';frame=@{width=$width;height=$height;pixelFormat='rgb565le';dataBase64=[Convert]::ToBase64String($pixels)}}|ConvertTo-Json -Depth 4 -Compress;exit
 }
 if($kind -in @('key','text','secure_attention')){
  $keyboard=@(Get-CimAssociatedInstance -InputObject $system[0] -ResultClassName Msvm_Keyboard)
  if($keyboard.Count -ne 1){throw 'console_keyboard_ambiguous'}
  if($kind -eq 'secure_attention'){
   $out=Invoke-CimMethod -InputObject $keyboard[0] -MethodName TypeCtrlAltDel
  }elseif($kind -eq 'text'){
   $text=[string]$r.console.text;if($text.Length -lt 1 -or $text.Length -gt 2048){throw 'console_text_bounds'}
   $out=Invoke-CimMethod -InputObject $keyboard[0] -MethodName TypeText -Arguments @{asciiText=$text}
  }else{
   $key=[int]$r.console.keyCode;if($key -lt 1 -or $key -gt 255){throw 'console_key_bounds'}
   $out=Invoke-CimMethod -InputObject $keyboard[0] -MethodName TypeKey -Arguments @{keyCode=[UInt32]$key}
  }
 }elseif($kind -eq 'pointer'){
  $mouse=@(Get-CimAssociatedInstance -InputObject $system[0] -ResultClassName Msvm_SyntheticMouse)
  if($mouse.Count -ne 1){throw 'console_mouse_ambiguous'}
  $x=[int]$r.console.x;$y=[int]$r.console.y
  if($x -lt 0 -or $x -gt 65535 -or $y -lt 0 -or $y -gt 65535){throw 'console_pointer_bounds'}
  $out=Invoke-CimMethod -InputObject $mouse[0] -MethodName SetAbsolutePosition -Arguments @{horizontalPosition=[Int32]$x;verticalPosition=[Int32]$y}
  if([UInt32]$out.ReturnValue -ne 0){throw 'console_pointer_not_completed'}
  if($r.console.click -eq $true){$out=Invoke-CimMethod -InputObject $mouse[0] -MethodName ClickButton -Arguments @{buttonIndex=[UInt32]1}}
 }else{throw 'console_action_invalid'}
 if([UInt32]$out.ReturnValue -ne 0){throw 'console_input_not_completed'}
 @{status='completed'}|ConvertTo-Json -Compress;exit
}
Observe | ConvertTo-Json -Depth 12 -Compress
