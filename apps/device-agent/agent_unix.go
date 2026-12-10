//go:build linux || darwin

package main

import (
	"context"
	"errors"
	"os"
	"syscall"
)

func prepareDeviceStateDirectory(directory string) error {
	return os.MkdirAll(directory, 0700)
}

func checkInstallPrivilege() error {
	if os.Geteuid() != 0 {
		return errors.New("run hitchlet install through sudo")
	}
	return nil
}

func deviceStopSignals() []os.Signal {
	return []os.Signal{os.Interrupt, syscall.SIGTERM}
}

func runAsDeviceService(ctx context.Context, directory string) error {
	return runDeviceAgent(ctx, directory)
}
