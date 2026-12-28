package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"

	"github.com/hitchlet/hitchlet/device-agent/internal/desktop"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

// A retired identity can only resume local cleanup. Replacing device.json also
// prevents installation from racing cleanup and reusing the old credentials.
type retirementRecord struct {
	Identity string `json:"identity"`
	Retired  bool   `json:"retired"`
}

func isRetiring(directory, identity string) bool {
	data, err := os.ReadFile(filepath.Join(directory, "device.json"))
	if err != nil {
		return false
	}
	var record retirementRecord
	return json.Unmarshal(data, &record) == nil && record.Retired && record.Identity == identity
}

func retireDevice(ctx context.Context, directory, identity string, options Options, removeService func() error) error {
	err := service.WriteInstalledFile(filepath.Join(directory, "device.json"), 0600, func(file io.Writer) error {
		return json.NewEncoder(file).Encode(retirementRecord{Identity: identity, Retired: true})
	})
	if err != nil {
		return fmt.Errorf("record retired device: %w", err)
	}
	return finishRetirement(ctx, directory, identity, options, removeService)
}

func finishRetirement(ctx context.Context, directory, identity string, options Options, removeService func() error) error {
	desktopErr := desktop.Retire(ctx, directory, identity)
	if desktopErr == nil {
		desktopErr = desktop.RemoveManagedDesktopAccount(ctx, directory, identity)
	}
	if errors.Is(desktopErr, desktop.ErrCleanupPending) {
		log.Print(desktopErr)
		desktopErr = nil
	}
	var vmErr, dockerErr error
	if options.RetireHostVMEngine != nil {
		vmErr = options.RetireHostVMEngine(ctx, directory)
	}
	if options.RetireManagedDocker != nil {
		dockerErr = options.RetireManagedDocker(ctx, directory)
	}
	if err := errors.Join(desktopErr, dockerErr); err != nil {
		return fmt.Errorf("remove retired device resources: %w", errors.Join(err, vmErr))
	}
	if vmErr != nil {
		if options.VMRestartRequired != nil && options.VMRestartRequired(vmErr) {
			log.Print(vmErr)
			return nil
		}
		return fmt.Errorf("remove retired VM engine: %w", vmErr)
	}
	if err := service.RemoveFile(filepath.Join(directory, "vm-runtime.json")); err != nil {
		return fmt.Errorf("remove retired VM runtime configuration: %w", err)
	}
	if err := os.RemoveAll(filepath.Join(directory, "tools")); err != nil {
		return fmt.Errorf("remove retired device tools: %w", err)
	}
	if err := removeService(); err != nil {
		return fmt.Errorf("remove retired device service: %w", err)
	}
	if err := service.RemoveListenerCertificate(directory); err != nil {
		return err
	}
	if err := os.RemoveAll(filepath.Join(directory, "device-assets")); err != nil {
		return err
	}
	if err := service.RemoveFile(filepath.Join(directory, "listener.json")); err != nil {
		return err
	}
	if err := service.RemoveFile(service.RegistrationPath(directory)); err != nil {
		return err
	}
	return service.RemoveFile(filepath.Join(directory, "device.json"))
}
