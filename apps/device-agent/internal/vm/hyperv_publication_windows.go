package vm

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
	"golang.org/x/sys/windows"
)

// CaptureWindowsTemplate exports only the named offline VM into a private staging tree.
func CaptureWindowsTemplate(out io.Writer, args []string) (err error) {
	if len(args) != 3 || !validTemplateName(args[1]) {
		return errors.New("capture requires Windows, a stopped VM GUID, a template name and an archive destination")
	}
	filename, err := templateArchivePath(args[2], true)
	if err != nil {
		return err
	}
	runtime, err := templateRuntime(service.StateDirectory())
	if err != nil {
		return err
	}
	stage, err := os.MkdirTemp(filepath.Dir(filename), ".hitchlet-capture-")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(stage)) }()
	const capture = `
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$vm=Get-VM -Id ([Guid]$env:HITCHLET_CAPTURE_VM)
if($vm.State -ne 'Off' -or @(Get-VMSnapshot -VM $vm).Count){throw 'Capture requires a stopped VM with merged checkpoints'}
if(@(Get-VMDvdDrive -VM $vm | Where-Object Path).Count){throw 'Eject installation media before capture'}
$drives=@(Get-VMHardDiskDrive -VM $vm)
if(!$drives.Count){throw 'No template disk'}
foreach($drive in $drives){
 $disk=Get-VHD -Path $drive.Path
 if($disk.VhdFormat -ne 'VHDX' -or $disk.ParentPath){throw 'Template disks must be standalone VHDX files'}
}
Export-VM -VM $vm -Path $env:HITCHLET_CAPTURE_STAGE -ErrorAction Stop
if((Get-VM -Id $vm.Id).State -ne 'Off'){throw 'VM changed state during export'}
$config=@(Get-ChildItem -LiteralPath $env:HITCHLET_CAPTURE_STAGE -Recurse -File -Filter '*.vmcx')
if($config.Count -ne 1){throw 'Expected exactly one exported VM'}
$root=$config[0].Directory.Parent.FullName
$descriptor=@{name=$env:HITCHLET_CAPTURE_NAME;exportRoot=$root;configRelativePath=$config[0].FullName.Substring($root.Length+1);guestOs='windows';generation=[int]$vm.Generation}
[IO.File]::WriteAllText((Join-Path $env:HITCHLET_CAPTURE_STAGE 'descriptor.json'),($descriptor|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
`
	cmd := exec.Command(service.WindowsPowerShell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", capture)
	cmd.Env = append(os.Environ(), "HITCHLET_CAPTURE_VM="+args[0], "HITCHLET_CAPTURE_NAME="+args[1], "HITCHLET_CAPTURE_STAGE="+stage)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("export stopped VM: %w: %.300s", err, output)
	}
	return runtime.packTemplate(out, filepath.Join(stage, "descriptor.json"), filename)
}

// PrewarmToolDisk delegates OCI verification to the installed runtime that will attach the disk.
func PrewarmToolDisk(out io.Writer, args []string) error {
	if len(args) != 3 && len(args) != 4 {
		return errors.New("prewarm requires a Windows device, registry origin, repository, manifest digest and optional credential file")
	}
	runtime, err := loadDeviceVMRuntime(context.Background(), service.StateDirectory())
	if err != nil {
		return err
	}
	if runtime == nil {
		return errors.New("install the Hyper-V Runtime before caching tool disks")
	}
	// Serialise prewarming across CLI processes. A closing handle releases the lock.
	lock, err := os.OpenFile(filepath.Join(filepath.Dir(runtime.config.Config), "tool-prewarm.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := windows.LockFileEx(windows.Handle(lock.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &windows.Overlapped{}); err != nil {
		return fmt.Errorf("reserve tool cache transfer: %w", err)
	}
	cmd := exec.Command(runtime.config.Node, append([]string{runtime.config.Entrypoint, "--prewarm-tool-disk"}, args...)...)
	cmd.Env = append(os.Environ(), "HITCHLET_HYPERV_RUNTIME_CONFIG="+runtime.config.Config)
	data, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("prewarm tool disk: %w", err)
	}
	digest := strings.TrimSpace(string(data))
	if !strings.HasPrefix(digest, "sha256:") || !vmAssetDigest.MatchString(strings.TrimPrefix(digest, "sha256:")) {
		return errors.New("invalid cached disk receipt")
	}
	_, err = fmt.Fprintln(out, digest)
	return err
}
