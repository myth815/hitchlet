package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const deviceServiceName = "HitchletDevice"

func StateDirectory() string {
	return filepath.Join(os.Getenv("ProgramData"), "Hitchlet", "Device")
}

func PrepareStateDirectory(directory string) error {
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	descriptor, err := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
	if err != nil {
		return err
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(directory, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, dacl, nil)
}

func CheckInstallPrivilege() error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return errors.New("run hitchlet install in Administrator PowerShell")
	}
	return nil
}

func StopSignals() []os.Signal {
	return []os.Signal{os.Interrupt}
}

func installDeviceService(directory string) error {
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer manager.Disconnect()
	binary := installedDevicePath()
	service, err := manager.OpenService(deviceServiceName)
	if err != nil && !errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return err
	}
	if service != nil {
		defer service.Close()
		if err := stopInstalledService(service); err != nil {
			return err
		}
	}
	if err := InstallExecutable(binary); err != nil {
		return err
	}
	if service == nil {
		service, err = manager.CreateService(deviceServiceName, binary, mgr.Config{
			DisplayName: "Hitchlet device service",
			StartType:   mgr.StartAutomatic,
		}, "agent", "--state", directory)
		if err != nil {
			return err
		}
		defer service.Close()
	}
	return service.Start()
}

func installedDevicePath() string {
	return filepath.Join(os.Getenv("ProgramFiles"), "Hitchlet", "hitchlet.exe")
}

func RemoveService() error {
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(deviceServiceName)
	if err == nil {
		defer service.Close()
		if err := service.Delete(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_MARKED_FOR_DELETE) {
			return err
		}
	} else if !errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) && !errors.Is(err, windows.ERROR_SERVICE_MARKED_FOR_DELETE) {
		return err
	}
	path := installedDevicePath()
	if err := RemoveFile(path); err == nil {
		return nil
	}
	// Use a unique retired path so a future installation never inherits a pending deletion.
	retired := fmt.Sprintf("%s.retired-%d", path, time.Now().UnixNano())
	if err := os.Rename(path, retired); err != nil {
		return err
	}
	filename, err := windows.UTF16PtrFromString(retired)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(filename, nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT)
}

func stopInstalledService(service *mgr.Service) error {
	status, err := service.Query()
	if err != nil || status.State == svc.Stopped {
		return err
	}
	if status.State != svc.StopPending {
		if _, err := service.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
			return err
		}
	}
	deadline := time.Now().Add(20 * time.Second)
	for status.State != svc.Stopped {
		if !time.Now().Before(deadline) {
			return fmt.Errorf("%s did not stop", deviceServiceName)
		}
		time.Sleep(200 * time.Millisecond)
		status, err = service.Query()
		if err != nil {
			return err
		}
	}
	return nil
}

type windowsDeviceService struct {
	directory string
	run       AgentRunner
}

func (h windowsDeviceService) Execute(_ []string, requests <-chan svc.ChangeRequest, statuses chan<- svc.Status) (bool, uint32) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- h.run(ctx, h.directory) }()
	running := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	statuses <- running
	for {
		select {
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				statuses <- running
			case svc.Stop, svc.Shutdown:
				statuses <- svc.Status{State: svc.StopPending}
				cancel()
				<-result
				return false, 0
			}
		case err := <-result:
			if err != nil {
				return true, 1
			}
			return false, 0
		}
	}
}

func runAsDeviceService(ctx context.Context, directory string, run AgentRunner) error {
	// Child runtimes inherit this service's selected interpreter, never a
	// machine-wide PATH or environment change.
	interpreter, err := selectedPowerShell(directory)
	if err != nil {
		return err
	}
	if err := os.Setenv("HITCHLET_PWSH_PATH", interpreter); err != nil {
		return err
	}
	active, err := svc.IsWindowsService()
	if err != nil {
		return err
	}
	if active {
		return svc.Run(deviceServiceName, windowsDeviceService{directory, run})
	}
	return run(ctx, directory)
}
