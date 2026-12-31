# The provider waits for cloud-final before requesting the single-use key.
# The seed contains only the allocation owner and a fixed socket-activated
# command. No boot-time credential, elevated shell or IP listener is needed.
function Add-LinuxProjectSeed($config) {
 $owner=$r.spec.linuxProjectOwner
 if($null -eq $owner){return}
 $account=$r.spec.linuxBootstrap.account
 if($owner -cnotmatch '\A[a-f0-9]{64}\z' -or $account -cnotmatch '\A[a-zA-Z_][a-zA-Z0-9_.-]{0,31}\z' -or $account -eq 'root'){throw 'hyperv_linux_project_invalid'}
 $asset=Join-Path (Split-Path -Parent $hitchletProgram) 'hyperv-guest-project.py'
 $socket=@"
[Socket]
ListenStream=/run/hitchlet-project.sock
SocketUser=$account
SocketMode=0600
Accept=yes

[Install]
WantedBy=sockets.target
"@
 $service=@"
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/local/libexec/hitchlet-project.py --serve $account $owner
StandardInput=socket
StandardOutput=null
StandardError=null
TimeoutStartSec=50
NoNewPrivileges=yes
LimitCORE=0
UMask=0077
StateDirectory=hitchlet-project
StateDirectoryMode=0700
"@
 $config.write_files=@(
  @{path='/usr/local/libexec/hitchlet-project.py';owner='root:root';permissions='0644';content=[IO.File]::ReadAllText($asset)}
  @{path='/etc/systemd/system/hitchlet-project.socket';owner='root:root';permissions='0644';content=$socket}
  @{path='/etc/systemd/system/hitchlet-project@.service';owner='root:root';permissions='0644';content=$service}
 )
 $config.runcmd=@('/usr/bin/systemctl daemon-reload','/usr/bin/systemctl enable --now hitchlet-project.socket')
}

# The native adapter owns the working tree and the lifetime of the seed ISO.
function New-LinuxVm([string]$source) {
 if($r.checkout){$disk=$source}
 else{
  $disk=Join-Path $directory 'root.vhdx'
  Copy-Item -LiteralPath $source -Destination $disk -ErrorAction Stop
  (Get-Item -LiteralPath $disk).IsReadOnly=$false
 }
 # New-VM appends the display name to -Path. Keep the full owner in the
 # allocation directory and marker without repeating it in the VMMS path.
 $leaf=Split-Path -Leaf $directory
 $name='hitchlet-'+$leaf.Substring(0,[Math]::Min(16,$leaf.Length))
 $vm=New-VM -Name $name -Generation 2 -Path (Join-Path $directory 'vm') -VHDPath $disk -SwitchName $r.spec.switchName -MemoryStartupBytes ([int64]$r.spec.resources.memoryMiB*1MB) -ErrorAction Stop
 $r.vmId=$vm.Id.ToString()
 Write-Marker 'registering' $r.vmId
 Set-VM -VM $vm -Notes $r.owner -AutomaticStartAction Nothing -AutomaticCheckpointsEnabled $false -SnapshotFileLocation (Join-Path $directory 'checkpoints') -SmartPagingFilePath (Join-Path $directory 'paging') -ErrorAction Stop
 Write-Marker 'owned'
 return $vm
}

function New-NoCloudMedia($vm) {
 $drive=Get-VMHardDiskDrive -VM $vm -ErrorAction Stop
 if($r.checkout){
  $root=Get-CheckoutChild $r.checkout.system
  $drive=@($drive | Where-Object Path -ieq $root)
  if($drive.Count -ne 1){throw 'hyperv_checkout_system_missing'}
  $drive=$drive[0]
 }
 Set-VMFirmware -VM $vm -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority -FirstBootDevice $drive -ErrorAction Stop
 $media=Join-Path $directory 'seed.iso'
 $proof=Join-Path $directory 'seed.pub'
 $staging=Join-Path $directory 'seed-staging'
 if(!(Test-Path -LiteralPath $media)){
  if(Test-Path -LiteralPath $proof){throw 'hyperv_nocloud_media_missing'}
  if(Test-Path -LiteralPath $staging){Assert-Tree $staging;Remove-Item -LiteralPath $staging -Recurse -Force}
  New-Item -ItemType Directory -Path $staging | Out-Null
  $files=Join-Path $staging 'files'
  New-Item -ItemType Directory -Path $files | Out-Null
  $hostKey=Join-Path $staging 'hostkey'
  $env:TEMP=$env:TMP=$staging
  try {
   $cmd=Start-Process -FilePath "$env:WINDIR\System32\OpenSSH\ssh-keygen.exe" -ArgumentList ('-q -t ed25519 -N "" -C hitchlet -f "'+$hostKey+'"') -NoNewWindow -Wait -PassThru
   if($cmd.ExitCode -ne 0){throw 'hyperv_nocloud_key_generation_failed'}
   $public=([IO.File]::ReadAllText($hostKey+'.pub')).Trim()
   $seed=$r.spec.linuxBootstrap
   $hostname='hitchlet-'+$vm.Id.ToString('N')
   $metadata=@{'instance-id'='iid-'+$vm.Id.ToString('N');'local-hostname'=$hostname}
   $config=@{
    hostname=$hostname;manage_etc_hosts=$true;preserve_hostname=$false
    users=@(@{name=$seed.account;shell='/bin/bash';lock_passwd=$true;ssh_authorized_keys=@($seed.clientPublicKey)})
    disable_root=$true;ssh_pwauth=$false;ssh_deletekeys=$true;ssh_genkeytypes=@('ed25519')
    ssh_keys=@{ed25519_private=[IO.File]::ReadAllText($hostKey);ed25519_public=$public}
   }
   Add-LinuxProjectSeed $config
   if($r.checkout){Add-LinuxCheckoutSeed $config}
   $utf8=[Text.UTF8Encoding]::new($false)
   [IO.File]::WriteAllText((Join-Path $files 'meta-data'),($metadata|ConvertTo-Json -Compress),$utf8)
   [IO.File]::WriteAllText((Join-Path $files 'user-data'),("#cloud-config`n"+($config|ConvertTo-Json -Depth 8 -Compress)),$utf8)
   Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class NoCloudMedia {
  public static void Write(object source, string path) {
    var stream = (IStream)source;
    var count = Marshal.AllocHGlobal(4);
    try {
      var bytes = new byte[65536];
      using (var file = new FileStream(path, FileMode.CreateNew)) {
        while (true) {
          stream.Read(bytes, bytes.Length, count);
          int size = Marshal.ReadInt32(count);
          if (size == 0) break;
          file.Write(bytes, 0, size);
        }
      }
    } finally { Marshal.FreeHGlobal(count); }
  }
}
'@
   $image=New-Object -ComObject IMAPI2FS.MsftFileSystemImage
   $image.FileSystemsToCreate=3
   $image.VolumeName='CIDATA'
   # The source files stay in our private staging tree until the ISO is
   # written. IMAPI must not keep a second, open copy of the guest key.
   $image.StageFiles=$false
   $root=$image.Root
   $root.AddTree($files,$false)
   $result=$image.CreateResultImage()
   $tmp=Join-Path $staging 'seed.iso'
   $stream=$result.ImageStream
   [NoCloudMedia]::Write($stream,$tmp)
   Move-Item -LiteralPath $tmp -Destination $media -ErrorAction Stop
   [IO.File]::WriteAllText($proof,$public,$utf8)
  } finally {
   if($stream){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($stream)}
   if($result){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($result)}
   if($root){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($root)}
   if($image){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($image)}
   Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction Stop
  }
 }
 Assert-NoReparse $media
 Assert-NoReparse $proof
 $drives=@(Get-VMDvdDrive -VM $vm -ErrorAction Stop)
 if(!$drives.Count -and $r.checkout){
  $locations=@(Get-FreeCheckoutLocations $vm $false)
  if(!$locations.Count){throw 'hyperv_checkout_scsi_slots_exhausted'}
  Add-VMDvdDrive -VM $vm -ControllerNumber 0 -ControllerLocation $locations[0] -Path $media -ErrorAction Stop
 }
 elseif(!$drives.Count){Add-VMDvdDrive -VM $vm -Path $media -ErrorAction Stop}
 elseif($r.checkout -and $drives.Count -eq 1 -and !$drives[0].Path){Set-VMDvdDrive -VMDvdDrive $drives[0] -Path $media -ErrorAction Stop}
 elseif($drives.Count -ne 1 -or $drives[0].Path -ine $media){throw 'hyperv_nocloud_media_changed'}
}

function Read-NoCloudHostKey($vm) {
 $media=Join-Path $directory 'seed.iso'
 $proof=Join-Path $directory 'seed.pub'
 $drives=@(Get-VMDvdDrive -VM $vm -ErrorAction Stop)
 if($drives.Count -eq 1 -and $drives[0].Path -ieq $media -and (Test-Path -LiteralPath $media)){
  Assert-NoReparse $media
  Assert-NoReparse $proof
  return [IO.File]::ReadAllText($proof).Trim()
 }
}
