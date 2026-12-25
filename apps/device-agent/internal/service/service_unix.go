//go:build linux || darwin

package service

import (
	"context"
	"errors"
	"os"
	"syscall"
)

func installedDevicePath() string { return installedDeviceBinary }

func PrepareStateDirectory(directory string) error {
	return os.MkdirAll(directory, 0700)
}

func CheckInstallPrivilege() error {
	if os.Geteuid() != 0 {
		return errors.New("run hitchlet install through sudo")
	}
	return nil
}

func StopSignals() []os.Signal {
	return []os.Signal{os.Interrupt, syscall.SIGTERM}
}

func runAsDeviceService(ctx context.Context, directory string, run AgentRunner) error {
	return run(ctx, directory)
}
