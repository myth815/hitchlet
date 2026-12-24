package docker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
	"golang.org/x/sys/unix"
)

const dockerDesktopApp = "/Applications/Docker.app"

func platformDockerDesktopUninstaller() string {
	return filepath.Join(dockerDesktopApp, "Contents", "MacOS", "uninstall")
}

func platformDockerDesktopFootprint() []string {
	return []string{
		filepath.Join(dockerDesktopApp, "Contents", "MacOS", "com.docker.backend"),
		platformDockerDesktopUninstaller(),
	}
}

func installPlatformDockerDesktop(ctx context.Context, artifact string) error {
	if _, err := os.Lstat(dockerDesktopApp); !errors.Is(err, os.ErrNotExist) {
		return errDesktopDockerConflict
	}
	mount, err := os.MkdirTemp("", "hitchlet-docker-desktop-")
	if err != nil {
		return err
	}
	defer os.Remove(mount)
	if err := service.RunCommand(ctx, "/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, artifact); err != nil {
		return err
	}
	defer func() {
		_ = service.RunCommand(context.WithoutCancel(ctx), "/usr/bin/hdiutil", "detach", mount)
	}()
	stage, err := os.MkdirTemp("/Applications", ".hitchlet-docker-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	app := filepath.Join(stage, "Docker.app")
	if err := service.RunCommand(ctx, "/usr/bin/ditto", filepath.Join(mount, "Docker.app"), app); err != nil {
		return err
	}
	if err := service.RunCommand(ctx, "/usr/bin/codesign", "--verify", "--deep", "--strict", app); err != nil {
		return err
	}
	// Rename exclusively so another installation cannot be replaced between
	// the initial inspection and publication.
	if err := unix.RenamexNp(app, dockerDesktopApp, unix.RENAME_EXCL); errors.Is(err, os.ErrExist) {
		return errDesktopDockerConflict
	} else {
		return err
	}
}

func dockerDesktopVirtualizationUnavailable(ctx context.Context) bool {
	fact, err := service.CommandOutput(ctx, "/usr/sbin/sysctl", "-n", "kern.hv_support")
	return err == nil && strings.TrimSpace(fact) == "0"
}

func platformDockerDesktopDataScope() bool {
	matches, err := filepath.Glob("/Users/*/Library/Containers/com.docker.docker/Data")
	return err == nil && len(matches) <= 1
}

func platformDockerDesktopAbsent() bool {
	_, err := os.Lstat(dockerDesktopApp)
	return errors.Is(err, os.ErrNotExist)
}

func removePlatformDockerDesktop(ctx context.Context) error {
	if err := service.RunCommand(ctx, platformDockerDesktopUninstaller()); err != nil {
		return err
	}
	return os.RemoveAll(dockerDesktopApp)
}
