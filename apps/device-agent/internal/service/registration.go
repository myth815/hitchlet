package service

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"
)

// The installer reads the service's first hello result locally. Opening another
// control connection would compete with the service for the same device.
type registration struct {
	Identity  string `json:"identity"`
	MachineID string `json:"machineId"`
}

func RegistrationPath(directory string) string {
	return filepath.Join(directory, "registration.json")
}

func RecordRegistration(directory, identity, machineID string) error {
	return WriteInstalledFile(RegistrationPath(directory), 0600, func(w io.Writer) error {
		return json.NewEncoder(w).Encode(registration{Identity: identity, MachineID: machineID})
	})
}

func waitForRegistration(ctx context.Context, directory, identity string) (string, error) {
	check := time.NewTicker(50 * time.Millisecond)
	defer check.Stop()
	for {
		data, err := os.ReadFile(RegistrationPath(directory))
		if err == nil {
			var result registration
			if err := json.Unmarshal(data, &result); err != nil {
				return "", err
			}
			if result.Identity != identity || result.MachineID == "" {
				return "", errors.New("device registration does not match this installation")
			}
			return result.MachineID, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		select {
		case <-ctx.Done():
			return "", errors.New("device service did not complete registration")
		case <-check.C:
		}
	}
}
