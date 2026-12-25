# Internal fixed native actions. JSON stdin contains VM ownership/spec or bounded console input.
# This file never enables Hyper-V, changes a host switch/firewall or creates credentials.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$r=[Console]::In.ReadToEnd() | ConvertFrom-Json
if($r.action -notin @('facts','prepare','inspect','import','configure','start','shutdown','stop','remove','console')){throw 'hyperv_action_unsupported'}
$available=$null -ne (Get-Command Get-VM -ErrorAction SilentlyContinue)
if($r.action -eq 'facts'){
 $facts=@{available=$available;hostArchitecture=[string]$env:PROCESSOR_ARCHITECTURE;implementedOperations=@('inspect','import','configure','start','stop','remove')}
 if($available){
  $computer=Get-CimInstance Win32_ComputerSystem
  $module=Get-Module Hyper-V -ListAvailable | Sort-Object Version -Descending | Select-Object -First 1
  $facts.hostOS='windows';$facts.hostCpuCount=[int]$computer.NumberOfLogicalProcessors;$facts.hostMemoryBytes=[long]$computer.TotalPhysicalMemory;$facts.hyperVVersion=$module.Version.ToString()
 }
 $facts | ConvertTo-Json -Depth 8 -Compress
 exit
}
if(!$available){throw 'hyperv_tools_unavailable'}
function Full([string]$p){return [IO.Path]::GetFullPath($p).TrimEnd('\')}
function Inside([string]$root,[string]$p){return (Full $p).StartsWith((Full $root)+'\',[StringComparison]::OrdinalIgnoreCase)}
$directory=Full $r.directory
if($directory -notmatch '^[A-Za-z]:\\' -or (Split-Path -Leaf $directory) -notmatch '^[a-f0-9]{64}$'){throw 'hyperv_directory_not_owned_root'}
if(!$r.owner.StartsWith('hitchlet/v1/'+(Split-Path -Leaf $directory))){throw 'hyperv_owner_key_mismatch'}
$marker=Join-Path $directory '.hitchlet-owner.json'
function Assert-NoReparse([string]$path){
 $p=$path
 while($p){
  if(Test-Path -LiteralPath $p){if((Get-Item -LiteralPath $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'hyperv_reparse_path'}}
  $next=Split-Path -Parent $p;if($next -eq $p){break};$p=$next
 }
}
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
function Write-Marker([string]$phase){
 $tmp=$marker+'.tmp';[IO.File]::WriteAllText($tmp,(@{owner=$r.owner;specHash=$r.specHash;phase=$phase}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
 Move-Item -LiteralPath $tmp -Destination $marker -Force
}
function Find-OwnedVm{
 # Query errors remain errors. A hidden/inaccessible known ID is never called absent.
 $all=@(Get-VM -ErrorAction Stop)
 if($r.vmId){
  $id=[Guid]::Parse([string]$r.vmId)
  $systems=@(Get-CimInstance -Namespace 'root/virtualization/v2' -ClassName Msvm_ComputerSystem -Filter ("Name='"+$id.ToString()+"'") -ErrorAction Stop)
  $found=@($all | Where-Object {$_.Id -eq $id})
  $others=@($all | Where-Object {$_.Id -ne $id -and ((Inside $directory $_.ConfigurationLocation) -or $_.Notes -ceq $r.owner)})
  if($others.Count -gt 0){throw 'hyperv_untracked_vm_in_allocation_directory'}
  if($systems.Count -gt 0 -and $found.Count -eq 0){throw 'hyperv_known_vm_not_visible'}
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
function Check-ToolShare {
 $share=Get-SmbShare -Name 'HitchletToolDisks' -ErrorAction Stop
 if((Full $share.Path) -ine (Full $r.toolCache)){throw 'hyperv_tool_share_path_changed'}
 $allows=@(Get-SmbShareAccess -Name $share.Name | Where-Object AccessControlType -eq Allow)
 if(!$allows.Count -or @($allows | Where-Object AccessRight -ne Read).Count){throw 'hyperv_tool_share_requires_read_access_only'}
}
function Verify-Parent([string]$path) {
 Assert-NoReparse $path
 $v=Get-VHD -Path $path -ErrorAction Stop
 if($v.VhdFormat -ne 'VHDX' -or $v.VhdType -notin @('Fixed','Dynamic') -or $v.ParentPath){throw 'hyperv_standalone_parent_required'}
}
function Vm-Observation($vm){
 $m=Read-Marker
 if($vm.Notes -cne $r.owner){throw 'hyperv_vm_owner_not_confirmed'}
 $drives=@(Get-VMHardDiskDrive -VM $vm -ErrorAction Stop)
 $toolAttached=$false
 $observedParents=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
 $expectedTool=Join-Path $directory 'tool.vhdx'
 $templateParents=@($r.spec.template.parentDisks | Where-Object {$_})
 $paths=New-Object 'System.Collections.Generic.List[string]'
 foreach($drive in $drives){
  $disk=[string]$drive.Path
  if(!$disk -or !(Inside $directory $disk)){throw 'hyperv_attached_disk_outside_allocation'}
  $isTool=(Full $disk) -ieq (Full $expectedTool)
  if($isTool -and ($r.spec.toolDisk.mode -ne 'differencing' -or $drive.ControllerType -ne 'SCSI' -or $drive.ControllerNumber -ne 0 -or $drive.ControllerLocation -ne 63)){throw 'hyperv_tool_attachment_mismatch'}
  $parent=if($isTool){Tool-Parent}else{$templateParents | Where-Object {(Split-Path -Leaf $_) -ieq (Split-Path -Leaf $disk)}}
  $verifiedParent=$false
  $chain=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $current=$disk
  while($current){
   if(!(Inside $directory $current)){
    if(!$parent -or (Full $current) -ine (Full $parent)){throw 'hyperv_disk_parent_outside_allocation'}
    Verify-Parent $current
    $verifiedParent=$true
    break
   }
   Assert-NoReparse $current
   if(!$chain.Add((Full $current))){throw 'hyperv_disk_parent_cycle'}
   if(!$paths.Contains($current)){$paths.Add($current)}
   $current=[string](Get-VHD -Path $current -ErrorAction Stop).ParentPath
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
 if($templateParents.Count){$result.templateParentsVerified=($observedParents.Count -eq $templateParents.Count)}
 if($toolAttached){$result.toolDisk=$r.spec.toolDisk}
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
 $names=@{}
 foreach($p in $r.spec.template.parentDisks){
  Verify-Parent $p
  if(!((Get-Item -LiteralPath $p).Attributes -band [IO.FileAttributes]::ReadOnly)){throw 'hyperv_template_parent_writable'}
  $name=Split-Path -Leaf $p
  if($names.ContainsKey($name)){throw 'hyperv_ambiguous_template_disk'}
  $names[$name]=$true
 }
 if($r.spec.toolDisk){
  $parent=Tool-Parent
  Verify-Parent $parent
  if(!((Get-Item -LiteralPath $parent).Attributes -band [IO.FileAttributes]::ReadOnly)){throw 'hyperv_tool_cache_writable'}
  if($r.spec.toolDisk.mode -eq 'read_only'){Check-ToolShare}
 }
 if($r.spec.resources.cpus -lt 1 -or $r.spec.resources.memoryMiB -lt 512){throw 'hyperv_resources_invalid'}
 if(@(Get-VMSwitch -ErrorAction Stop | Where-Object {$_.Name -ceq $r.spec.switchName}).Count -ne 1){throw 'hyperv_existing_switch_unavailable'}
}
Assert-NoReparse $directory
if($r.action -eq 'prepare'){
 Check-Template
 if(!(Test-Path -LiteralPath (Split-Path -Parent $directory))){throw 'hyperv_work_root_missing'}
 @{prepared=$true}|ConvertTo-Json -Compress;exit
}
if($r.action -eq 'import'){
 $before=Observe
 if($before.presence -ne 'absent'){throw 'hyperv_import_must_not_repeat'}
 Check-Template
 New-Item -ItemType Directory -Path $directory | Out-Null
 Write-Marker 'importing'
 $source=@{}
 try {
  if($r.spec.template.parentDisks){
   $staging=Join-Path $directory 'import-source'
   New-Item -ItemType Directory -Path $staging | Out-Null
   foreach($parent in $r.spec.template.parentDisks){
    New-VHD -Path (Join-Path $staging (Split-Path -Leaf $parent)) -ParentPath $parent -Differencing -ErrorAction Stop | Out-Null
   }
   $source.VhdSourcePath=$staging
  }
 } catch {
  # No VM registration was attempted. Only this new, marked staging tree exists.
  $null=Read-Marker
  Assert-Tree $directory
  if(Find-OwnedVm){throw 'hyperv_preimport_ownership_changed'}
  Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction Stop
  @{failedBeforeRegistration=$true}|ConvertTo-Json -Compress;exit
 }
 $vm=Import-VM @source -Path $r.spec.template.configPath -Copy -GenerateNewId -VirtualMachinePath (Join-Path $directory 'vm') -VhdDestinationPath (Join-Path $directory 'disks') -SnapshotFilePath (Join-Path $directory 'checkpoints') -SmartPagingFilePath (Join-Path $directory 'paging') -Confirm:$false -ErrorAction Stop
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
 if($r.readGuestIdentity -eq $true -or $r.spec.template.parentDisks -or $r.spec.toolDisk){Set-VM -VM $vm -AutomaticCheckpointsEnabled $false -ErrorAction Stop}
 if($r.spec.toolDisk.mode -eq 'differencing'){
  $parent=Tool-Parent
  $child=Join-Path $directory 'tool.vhdx'
  $slot=@(Get-VMHardDiskDrive -VM $vm | Where-Object {$_.ControllerType -eq 'SCSI' -and $_.ControllerNumber -eq 0 -and $_.ControllerLocation -eq 63})
  if($slot.Count -and $slot[0].Path -ine $child){throw 'hyperv_tool_slot_occupied'}
  if(!(Test-Path -LiteralPath $child)){New-VHD -Path $child -ParentPath $parent -Differencing | Out-Null}
  Assert-NoReparse $child
  if((Get-VHD -Path $child).ParentPath -ine $parent){throw 'hyperv_tool_parent_changed'}
  if(!$slot.Count){Add-VMHardDiskDrive -VM $vm -ControllerType SCSI -ControllerNumber 0 -ControllerLocation 63 -Path $child -ErrorAction Stop}
 }
 Set-VMProcessor -VM $vm -Count $r.spec.resources.cpus -ErrorAction Stop
 Set-VMMemory -VM $vm -DynamicMemoryEnabled $false -StartupBytes ([int64]$r.spec.resources.memoryMiB*1MB) -ErrorAction Stop
 Set-VMNetworkAdapter -VMNetworkAdapter $nics[0] -DynamicMacAddress -ErrorAction Stop
 Connect-VMNetworkAdapter -VMNetworkAdapter $nics[0] -SwitchName $r.spec.switchName -ErrorAction Stop
 Write-Marker 'owned'
}
if($r.action -eq 'start'){
 $vm=Get-OwnedVm;if(!$vm){throw 'hyperv_vm_missing'}
 if([string]$vm.State -ne 'Running'){Start-VM -VM $vm -ErrorAction Stop | Out-Null}
}
if($r.action -eq 'shutdown'){
 $vm=Get-OwnedVm;if(!$vm){throw 'hyperv_vm_missing'}
 if([string]$vm.State -eq 'Running'){Stop-VM -VM $vm -Confirm:$false -ErrorAction Stop | Out-Null}
}
if($r.action -in @('stop','remove')){
 $vm=Get-OwnedVm
 if($vm -and $r.orphanedFilesOnly -eq $true){throw 'hyperv_orphaned_vm_still_present'}
 if($vm -and [string]$vm.State -ne 'Off'){Stop-VM -VM $vm -TurnOff -Confirm:$false -ErrorAction Stop | Out-Null}
 if($r.action -eq 'remove'){
  if($vm){
   $vm=Get-OwnedVm;if([string]$vm.State -ne 'Off'){throw 'hyperv_stop_not_confirmed'}
   Remove-VM -VM $vm -Force -Confirm:$false -ErrorAction Stop
  }
  if(Find-OwnedVm){throw 'hyperv_vm_still_present'}
  # Remove-VM does not delete VHDX. Only the exact marked allocation tree is removed.
  if(Test-Path -LiteralPath $directory){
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
 $system=@(Get-WmiObject -Namespace 'root\virtualization\v2' -Class Msvm_ComputerSystem -Filter ("Name='"+$vm.Id.ToString()+"'"))
 if($system.Count -ne 1){throw 'console_vm_identity_unknown'}
 $kind=[string]$r.console.kind
 if($kind -eq 'access'){
  $null=Get-WmiObject -Namespace 'root\virtualization\v2' -Class Msvm_Keyboard -List
  $null=Get-WmiObject -Namespace 'root\virtualization\v2' -Class Msvm_VirtualSystemManagementService -List
  @{status='available'}|ConvertTo-Json -Compress;exit
 }
 if($kind -eq 'frame'){
  $width=[int]$r.console.width;$height=[int]$r.console.height
  if($width -lt 16 -or $width -gt 1024 -or $height -lt 16 -or $height -gt 768){throw 'console_frame_bounds'}
  $settings=@($system[0].GetRelated('Msvm_VirtualSystemSettingData','Msvm_SettingsDefineState',$null,$null,'SettingData','ManagedElement',$false,$null))
  $manager=@(Get-WmiObject -Namespace 'root\virtualization\v2' -Class Msvm_VirtualSystemManagementService)
  if($settings.Count -ne 1 -or $manager.Count -ne 1){throw 'console_setting_ambiguous'}
  $params=$manager[0].GetMethodParameters('GetVirtualSystemThumbnailImage')
  $params['TargetSystem']=$settings[0].Path.Path;$params['WidthPixels']=[UInt16]$width;$params['HeightPixels']=[UInt16]$height
  $out=$manager[0].InvokeMethod('GetVirtualSystemThumbnailImage',$params,$null)
  if([UInt32]$out['ReturnValue'] -ne 0){throw 'console_frame_not_completed'}
  [byte[]]$pixels=Normalize-Rgb565Thumbnail ([byte[]]$out['ImageData']) $width $height
  @{status='captured';frame=@{width=$width;height=$height;pixelFormat='rgb565le';dataBase64=[Convert]::ToBase64String($pixels)}}|ConvertTo-Json -Depth 4 -Compress;exit
 }
 if($kind -in @('key','text','secure_attention')){
  $keyboard=@($system[0].GetRelated('Msvm_Keyboard'))
  if($keyboard.Count -ne 1){throw 'console_keyboard_ambiguous'}
  if($kind -eq 'secure_attention'){
   $out=$keyboard[0].TypeCtrlAltDel()
  }elseif($kind -eq 'text'){
   $text=[string]$r.console.text;if($text.Length -lt 1 -or $text.Length -gt 2048){throw 'console_text_bounds'}
   $out=$keyboard[0].TypeText($text)
  }else{
   $key=[int]$r.console.keyCode;if($key -lt 1 -or $key -gt 255){throw 'console_key_bounds'}
   $out=$keyboard[0].TypeKey([UInt32]$key)
  }
 }elseif($kind -eq 'pointer'){
  $mouse=@($system[0].GetRelated('Msvm_SyntheticMouse'))
  if($mouse.Count -ne 1){throw 'console_mouse_ambiguous'}
  $x=[int]$r.console.x;$y=[int]$r.console.y
  if($x -lt 0 -or $x -gt 65535 -or $y -lt 0 -or $y -gt 65535){throw 'console_pointer_bounds'}
  $out=$mouse[0].SetAbsolutePosition([Int32]$x,[Int32]$y)
  if([UInt32]$out.ReturnValue -ne 0){throw 'console_pointer_not_completed'}
  if($r.console.click -eq $true){$out=$mouse[0].ClickButton([UInt32]1)}
 }else{throw 'console_action_invalid'}
 if([UInt32]$out.ReturnValue -ne 0){throw 'console_input_not_completed'}
 @{status='completed'}|ConvertTo-Json -Compress;exit
}
Observe | ConvertTo-Json -Depth 12 -Compress
