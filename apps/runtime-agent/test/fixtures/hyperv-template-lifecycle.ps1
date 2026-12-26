param([Parameter(Mandatory=$true)][string]$TestRoot)
$ErrorActionPreference='Stop'
$tokens=$null
$errors=$null
$source=Join-Path $PSScriptRoot '../../src/drivers/hyperv-local.ps1'
$ast=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if($errors.Count){throw $errors[0]}

# Run the shipped actions and their observation/ownership helpers. Only the OS
# providers are replaced. All filesystem operations use the temporary test root.
$actions=@{}
foreach($statement in $ast.EndBlock.Statements){
    if($statement -is [Management.Automation.Language.FunctionDefinitionAst]){
        . ([ScriptBlock]::Create($statement.Extent.Text))
    }elseif($statement -is [Management.Automation.Language.IfStatementAst]){
        $condition=$statement.Clauses[0].Item1.Extent.Text
        if($condition -in @('$r.action -eq ''import''','$r.action -eq ''configure''','$r.action -eq ''start''','$r.action -in @(''stop'',''remove'')')){
            $actions[$condition]=[ScriptBlock]::Create($statement.Extent.Text)
        }
    }
}
if($actions.Count -ne 4){throw 'Expected the native import, configure, start and remove actions'}
function Check($condition,[string]$message){if(!$condition){throw $message}}
$directory=Join-Path $TestRoot ('a'*64)
$marker=Join-Path $directory '.hitchlet-owner.json'
$importLock=Join-Path $directory '.hitchlet-import.lock'
$parents=@('os.vhdx','work.vhdx','user.vhdx') | ForEach-Object {Join-Path $TestRoot $_}
$config=Join-Path $TestRoot 'source.vmcx'
[IO.File]::WriteAllText($config,'configuration')
$r=[PSCustomObject]@{
    action='import'; vmId=$null; owner='hitchlet/v1/test'; specHash='hash'
    toolCache=(Join-Path $TestRoot 'cache')
    spec=@{
        template=@{configPath=$config;configSha256=(Get-FileHash $config).Hash.ToLowerInvariant();parentDisks=$parents}
        toolDisk=@{digest=('sha256:'+('d'*64));mode='differencing'}
        resources=@{cpus=2;memoryMiB=2048};switchName='lease switch'
    }
}
$env:PROCESSOR_ARCHITECTURE='AMD64'
$toolParent=Tool-Parent
$script:headers=@{}
$script:registered=$null
$script:planned=$null
$script:devices=@()
$script:failSecondSwap=$true
$script:switchRepairs=0
$script:startCount=0
$script:unreadable=$null
$script:cimReads=0
$script:cimOnly=$null
$script:nic=[PSCustomObject]@{SwitchName='source switch';DynamicMacAddressEnabled=$true;IPAddresses=@()}

function Add-TestDisk([string]$path,[long]$size,[string]$parent){
    $null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    [IO.File]::WriteAllText($path,'fixture disk')
    $type=if($parent){'Differencing'}else{'Dynamic'}
    $script:headers[$path]=[PSCustomObject]@{
        VhdFormat='VHDX';VhdType=$type;Size=$size;ParentPath=$parent
        LogicalSectorSize=512;PhysicalSectorSize=4096
    }
}
Add-TestDisk $parents[0] 80GB ''
Add-TestDisk $parents[1] 2TB ''
Add-TestDisk $parents[2] 200GB ''
Add-TestDisk $toolParent 4TB ''
foreach($parent in ($parents+@($toolParent))){(Get-Item -LiteralPath $parent).IsReadOnly=$true}
function Get-VHD([string]$Path){
    if($Path -eq $script:unreadable){throw 'fixture parent unavailable'}
    if($Path -eq $toolParent){throw 'Cached tool disk reopened during lease'}
    if(!$script:headers.ContainsKey($Path)){throw "Unexpected VHD $Path"}
    $script:headers[$Path]
}
function New-VHD([string]$Path,[string]$ParentPath,[long]$SizeBytes,[switch]$Dynamic,[switch]$Differencing,[int]$LogicalSectorSizeBytes,[int]$PhysicalSectorSizeBytes){
    if($Differencing){$SizeBytes=$script:headers[$ParentPath].Size}
    Add-TestDisk $Path $SizeBytes $ParentPath
}
function Get-VM {if($script:registered){$script:registered}}
function Get-CimInstance($Namespace,$ClassName,$Filter){
    $script:cimReads++
    if($script:cimOnly){$script:cimOnly}
}
function Get-VMSwitch {[PSCustomObject]@{Name='lease switch'}}
function Get-VMDvdDrive($VM){}
function Get-VMHardDiskDrive($VM){$script:devices}
function Get-VMNetworkAdapter($VM){$script:nic}
function Get-VMProcessor($VM){[PSCustomObject]@{Count=2}}
function Get-VMMemory($VM){[PSCustomObject]@{Startup=2GB;DynamicMemoryEnabled=$false}}
function Set-VMProcessor($VM,$Count){}
function Set-VMMemory($VM,$DynamicMemoryEnabled,$StartupBytes){}
function Set-VMNetworkAdapter($VMNetworkAdapter,[switch]$DynamicMacAddress){}
function Connect-VMNetworkAdapter($VMNetworkAdapter,$SwitchName){$VMNetworkAdapter.SwitchName=$SwitchName}
function Disconnect-VMNetworkAdapter($VMNetworkAdapter){$script:switchRepairs++}
function Set-VM($VM,$Notes,$AutomaticStartAction,$AutomaticCheckpointsEnabled,[switch]$Passthru){
    if($PSBoundParameters.ContainsKey('Notes')){$VM.Notes=$Notes}
    if($PSBoundParameters.ContainsKey('AutomaticStartAction')){$VM.AutomaticStartAction=$AutomaticStartAction}
    if($Passthru){$VM}
}
function Compare-VM($Path,[switch]$Copy,[switch]$GenerateNewId,$VirtualMachinePath,$VhdSourcePath,$VhdDestinationPath,$SnapshotFilePath,$SmartPagingFilePath,$CompatibilityReport){
    if($CompatibilityReport){
        $CompatibilityReport.Incompatibilities=@()
        return $CompatibilityReport
    }
    Check ($Copy -and $GenerateNewId) 'Import must preserve the source and generate a new identity'
    $script:planned=[PSCustomObject]@{Id=[Guid]::NewGuid();State='Off';Generation=2;ConfigurationLocation=$VirtualMachinePath;SnapshotFileLocation=$SnapshotFilePath;SmartPagingFilePath=$SmartPagingFilePath;Notes='author';AutomaticStartAction='Start'}
    $script:devices=@()
    foreach($file in $parents){
        $name=Split-Path -Leaf $file
        $script:devices+=[PSCustomObject]@{Path=(Join-Path $VhdSourcePath $name);ControllerType='SCSI';ControllerNumber=0;ControllerLocation=$script:devices.Count}
    }
    [PSCustomObject]@{VM=$script:planned;destination=$VhdDestinationPath;Incompatibilities=@([PSCustomObject]@{MessageId=33012;Source=$script:nic})}
}
function Import-VM($CompatibilityReport,[switch]$Confirm){
    Check ($script:planned.Notes -eq $r.owner -and $script:planned.AutomaticStartAction -eq 'Nothing') 'Registration must be stopped and bound to this lease'
    Check ($CompatibilityReport.Incompatibilities.Count -eq 0 -and $script:switchRepairs -gt 0) 'Source switch was not repaired before registration'
    foreach($disk in $script:devices){
        $source=Get-VHD $disk.Path
        $name=Split-Path -Leaf $disk.Path
        $original=$script:headers[(Join-Path $TestRoot $name)]
        Check (!$source.ParentPath -and $source.VhdType -eq 'Dynamic' -and $source.Size -eq $original.Size) 'Import could copy a parent chain or changed the disk geometry'
        $disk.Path=Join-Path $CompatibilityReport.destination $name
        Add-TestDisk $disk.Path $source.Size ''
    }
    $script:registered=$script:planned
    $script:registered
}
function Set-VMHardDiskDrive($VMHardDiskDrive,[string]$Path){
    if($script:failSecondSwap -and $VMHardDiskDrive.ControllerLocation -eq 1){
        $script:failSecondSwap=$false
        throw 'injected partial disk swap'
    }
    $VMHardDiskDrive.Path=$Path
}
function Add-VMHardDiskDrive($VM,$ControllerType,$ControllerNumber,$ControllerLocation,$Path){
    $script:devices+=[PSCustomObject]@{Path=$Path;ControllerType=$ControllerType;ControllerNumber=$ControllerNumber;ControllerLocation=$ControllerLocation}
}
function Start-VM($VM){$script:startCount++;$VM.State='Running'}
function Stop-VM($VM,[switch]$TurnOff,[switch]$Confirm){$VM.State='Off'}
function Remove-VM($VM,[switch]$Force,[switch]$Confirm){$script:registered=$null}

. (Join-Path $PSScriptRoot '../../src/drivers/hyperv-windows-first-boot.ps1')
$r | Add-Member -NotePropertyName windowsFirstBoot -NotePropertyValue $true
$script:mounts=@()
function Get-VMFirmware($VM) {
    # Data comes before the OS and a separate tool disk is listed too.
    $order=foreach($slot in (1,2,0,3)){[pscustomobject]@{Device=$script:devices[$slot]}}
    [pscustomobject]@{BootOrder=$order}
}
function Mount-VHD([string]$Path,[switch]$ReadOnly,[switch]$NoDriveLetter,[switch]$Passthru) {
    $script:mounted=Split-Path -Leaf $Path
    $script:mounts+=($script:mounted+':'+[bool]$ReadOnly)
    Check ($ReadOnly -or $script:mounted -eq 'os.vhdx') 'Data disk mounted writable'
    [pscustomobject]@{Number=7}
}
function Dismount-VHD([string]$Path){$script:mounted=$null}
function Get-Disk { process { $_ } }
function Get-Partition($DiskNumber){[pscustomobject]@{Type='Basic';DiskNumber=$DiskNumber}}
function Add-PartitionAccessPath($InputObject,$AccessPath) {
    if($script:mounted -eq 'os.vhdx'){
        $dir=Join-Path $AccessPath.TrimEnd([char[]]'\/') 'Windows\Setup\State'
        [void][IO.Directory]::CreateDirectory($dir)
        [IO.File]::WriteAllText((Join-Path $dir 'State.ini'),'ImageState=IMAGE_STATE_GENERALIZE_RESEAL_TO_OOBE')
    }
}
function Remove-PartitionAccessPath($InputObject,$AccessPath) {
    $os=Join-Path $AccessPath.TrimEnd([char[]]'\/') 'Windows'
    if(Test-Path -LiteralPath $os){
        $answer=Join-Path $os 'Panther\Unattend\Unattend.xml'
        if(Test-Path $answer){$script:answer=[xml](Get-Content -LiteralPath $answer -Raw)}
        Remove-Item -LiteralPath $os -Recurse -Force
    }
}
function Get-WinSystemLocale {[pscustomobject]@{Name='en-US'}}

# Exercise both an interrupted allocation being returned and an interrupted
# allocation retrying its exact native VM before completing startup.
foreach($finish in @($false,$true)){
    $script:failSecondSwap=$true
    $r.vmId=$null
    $r.action='import'
    . $actions['$r.action -eq ''import''']
    $r.action='configure'
    try{. $actions['$r.action -eq ''configure'''];throw 'Expected an interrupted swap'}catch{if($_.Exception.Message -ne 'injected partial disk swap'){throw}}
    $r.action='start'
    try{. $actions['$r.action -eq ''start'''];throw 'Placeholder VM booted'}catch{if($_.Exception.Message -ne 'hyperv_template_children_unconfirmed'){throw}}
    Check ($script:startCount -eq 0) 'Unexpected partial boot'
    if($finish){
        $r.action='configure'
        . $actions['$r.action -eq ''configure''']
        Check (!(Test-Path -LiteralPath (Join-Path $directory 'import-source')) -and !(Test-Path -LiteralPath (Join-Path $directory 'import-disks'))) 'Import-only disks still present'
        Check (($script:mounts -join ',') -eq 'work.vhdx:True,user.vhdx:True,os.vhdx:True,os.vhdx:False') 'Should inspect only owned template disks and write only the Windows volume'
        $names=@($script:answer.unattend.settings.component.UserAccounts.LocalAccounts.LocalAccount.Name)
        Check (($names -join ',') -eq 'HitchletBoot,workspace') 'No managed workspace in the answer'
        Check (Test-Path -LiteralPath (Join-Path $directory '.hitchlet-guest.xml')) 'Missing protected credential'
        Check ($script:devices.Count -eq 4) 'Expected OS, workspace, profile and tool drives'
        for($slot=0;$slot -lt $parents.Count;$slot++){
            $disk=$script:devices[$slot]
            Check ($disk.ControllerLocation -eq $slot -and (Get-VHD $disk.Path).ParentPath -eq $parents[$slot]) 'Template slot or lease parent changed'
        }
        $tool=$script:devices[3]
        Check ($tool.ControllerLocation -eq 63 -and (Get-VHD $tool.Path).ParentPath -eq $toolParent) 'Tool attached to the wrong slot or parent'
        # A checkpoint filename does not change ownership of the original disk.
        $checkpoint=Join-Path $directory 'os-checkpoint.avhdx'
        Add-TestDisk $checkpoint 80GB $script:devices[0].Path
        $script:devices[0].Path=$checkpoint
        $toolCheckpoint=Join-Path $directory 'tool-checkpoint.avhdx'
        Add-TestDisk $toolCheckpoint 4TB $tool.Path
        $tool.Path=$toolCheckpoint
        . $actions['$r.action -eq ''configure''']
        Check ($script:mounts.Count -eq 4) 'Repeated configure rewrote the initial credentials'
        Check ($tool.Path -eq $toolCheckpoint) 'Reconfiguration replaced the original tool checkpoint'
        $r.action='start'
        . $actions['$r.action -eq ''start''']
        Check ($script:startCount -eq 1 -and $script:registered.State -eq 'Running') 'Verified VM did not start'
        $script:cimReads=0
        Check ((Observe).vm.id -eq $script:registered.Id.ToString()) 'Exact native GUID did not observe as present'
        Check ($script:cimReads -eq 0) 'A visible GUID unnecessarily queried the second inventory'
        $script:cimOnly=$script:registered
        $script:registered=$null
        try{Observe;throw 'Hidden VM was treated as absent'}catch{
            if($_.Exception.Message -ne 'hyperv_known_vm_not_visible'){throw}
        }finally{
            $script:registered=$script:cimOnly
            $script:cimOnly=$null
        }
        Check ($script:cimReads -eq 1) 'Known missing GUID requires its second native inventory'
        $foreign=Join-Path $TestRoot 'foreign.vhdx'
        Add-TestDisk $foreign 10GB ''
        $osChild=$script:headers[$checkpoint].ParentPath
        $script:headers[$osChild].ParentPath=$foreign
        $r.action='remove'
        try{. $actions['$r.action -in @(''stop'',''remove'')'];throw 'Unexpected external chain was removed'}catch{
            if($_.Exception.Message -ne 'hyperv_disk_parent_outside_allocation'){throw}
        }
        $script:headers[$osChild].ParentPath=$parents[0]
        $script:unreadable=$parents[0]
        $observation=Vm-Observation $script:registered
        Check ($observation.presence -eq 'present' -and !$observation.vm.templateParentsVerified) 'Unhealthy parent was mistaken for a bootable chain or a lost lease'
    }
    $r.action='remove'
    . $actions['$r.action -in @(''stop'',''remove'')']
    Check (!$script:registered -and !(Test-Path -LiteralPath $directory)) 'Lease still present after return'
    if($finish){Check ([IO.File]::ReadAllText($foreign) -eq 'fixture disk') 'Foreign disk was removed'}
    foreach($parent in ($parents+@($toolParent))){
        Check ((Get-Item -LiteralPath $parent).IsReadOnly -and [IO.File]::ReadAllText($parent) -eq 'fixture disk') 'Published parent modified'
    }
}
$r.vmId=$null
$r | Add-Member -NotePropertyName orphanedFilesOnly -NotePropertyValue $true
$null=[IO.Directory]::CreateDirectory($directory)
$guard=[IO.File]::Open($importLock,'CreateNew','ReadWrite','None')
Write-Marker 'preparing'
try{
    Check ((Observe).reason -eq 'owned_files_remain') 'Live preparation was treated as abandoned'
    try{. $actions['$r.action -in @(''stop'',''remove'')'];throw 'Live preparation was deleted'}catch{
        if($_.Exception.Message -ne 'hyperv_import_still_active_or_submitted'){throw}
    }
}finally{$guard.Dispose()}
Check ((Observe).reason -eq 'import_preparation_abandoned') 'Dead preparation was not recognized'
. $actions['$r.action -in @(''stop'',''remove'')']
Check (!(Test-Path -LiteralPath $directory) -and (Test-Path -LiteralPath $toolParent)) 'Preparation rollback changed cache ownership'
'Native template lifecycle verified'
