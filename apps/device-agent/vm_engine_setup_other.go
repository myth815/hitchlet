//go:build !darwin && !windows

package main

import (
	"context"
	"errors"
)

const platformVMEngine = ""

func preparePlatformVMEngine(context.Context, string, vmEngineSetup) (vmEngineSetupReceipt, error) {
	return vmEngineSetupReceipt{}, errors.New("VM engine installer is unavailable on this platform")
}

func retirePlatformVMEngine(context.Context, string, string) (string, error) {
	return "retained", nil
}
