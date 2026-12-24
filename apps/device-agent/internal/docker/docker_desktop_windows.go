package docker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func dockerDesktopProgramDirectory() string {
	return filepath.Join(os.Getenv("ProgramFiles"), "Docker", "Docker")
}

func platformDockerDesktopUninstaller() string {
	return filepath.Join(dockerDesktopProgramDirectory(), "Docker Desktop Installer.exe")
}

func platformDockerDesktopFootprint() []string {
	return []string{
		filepath.Join(dockerDesktopProgramDirectory(), "Docker Desktop.exe"),
		platformDockerDesktopUninstaller(),
	}
}

func installPlatformDockerDesktop(ctx context.Context, artifact string) error {
	if _, err := os.Lstat(dockerDesktopProgramDirectory()); !errors.Is(err, os.ErrNotExist) {
		return errDesktopDockerConflict
	}
	users := filepath.Join(os.Getenv("SystemDrive")+string(os.PathSeparator), "Users")
	installations, err := filepath.Glob(filepath.Join(users, "*", "AppData", "Local", "Programs", "DockerDesktop", "Docker Desktop.exe"))
	if err != nil || len(installations) != 0 {
		return errDesktopDockerConflict
	}
	// The installer owns the default Docker Desktop pipe and integration. An
	// independent daemon may already be listening at that exact address.
	probe, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	if conn, err := dialLocalDocker(probe, systemDockerPipe); err == nil {
		conn.Close()
		return errDesktopDockerConflict
	}
	err = service.RunCommand(ctx, artifact, "install", "--quiet", "--backend=wsl-2", "--no-windows-containers")
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 3010 && !platformDockerDesktopAbsent() {
		return nil // Windows reports a successful install that needs a reboot.
	}
	return err
}

func dockerDesktopVirtualizationUnavailable(context.Context) bool { return false }

func platformDockerDesktopDataScope() bool {
	users := filepath.Join(os.Getenv("SystemDrive")+string(os.PathSeparator), "Users")
	matches, err := filepath.Glob(filepath.Join(users, "*", "AppData", "Local", "Docker", "wsl"))
	return err == nil && len(matches) <= 1
}

func platformDockerDesktopAbsent() bool {
	_, program := os.Lstat(filepath.Join(dockerDesktopProgramDirectory(), "Docker Desktop.exe"))
	_, installer := os.Lstat(platformDockerDesktopUninstaller())
	return errors.Is(program, os.ErrNotExist) && errors.Is(installer, os.ErrNotExist)
}

func removePlatformDockerDesktop(ctx context.Context) error {
	return service.RunCommand(ctx, platformDockerDesktopUninstaller(), "uninstall", "--quiet", "--keep-data")
}
