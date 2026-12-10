package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

const ubuntuDockerPackage = "docker.io"
const systemDockerSocket = "/var/run/docker.sock"

var dockerInstaller sync.Mutex

type managedDockerInstall struct {
	OperationID string `json:"operationId"`
	EngineID    string `json:"engineId,omitempty"`
	Removing    bool   `json:"removing,omitempty"`
}

type dockerRetirement struct {
	OperationID        string `json:"operationId"`
	EngineID           string `json:"engineId"`
	Type               string `json:"type"`
	InstallOperationID string `json:"installOperationId,omitempty"`
	Finalized          bool   `json:"finalized,omitempty"`
}

type dockerInstallReceipt struct {
	Type     string `json:"type"`
	NativeID string `json:"nativeId,omitempty"`
	Version  string `json:"version,omitempty"`
	Managed  *bool  `json:"managed,omitempty"`
}

func installDockerForController(serviceContext context.Context, client devicechannel.Client, directory, requestID string) {
	if !relayID.MatchString(requestID) {
		return
	}
	ctx, cancel := context.WithTimeout(serviceContext, 4*time.Minute)
	defer cancel()
	_ = client.Respond(ctx, requestID, 4096, func(data []byte) (any, error) {
		var input struct {
			OperationID string `json:"operationId"`
		}
		if err := json.Unmarshal(data, &input); err != nil || !relayID.MatchString(input.OperationID) {
			return dockerInstallReceipt{Type: "failed"}, nil
		}
		engine, managed, err := ensureUbuntuDocker(ctx, directory, input.OperationID)
		if err != nil {
			log.Printf("Docker install: %v", err)
			return dockerInstallReceipt{Type: "failed"}, nil
		}
		return dockerInstallReceipt{Type: "ready", NativeID: engine.NativeID, Version: engine.Version, Managed: &managed}, nil
	})
}

func dockerInstallPath(directory string) string {
	return filepath.Join(directory, "managed-docker.json")
}

func readDockerInstall(path string) (*managedDockerInstall, error) {
	content, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var record managedDockerInstall
	if err := json.Unmarshal(content, &record); err != nil || !relayID.MatchString(record.OperationID) {
		return nil, errors.New("managed Docker record is invalid")
	}
	return &record, nil
}

func writeDockerInstall(path string, record *managedDockerInstall) error {
	return writeInstalledFile(path, 0600, func(file io.Writer) error {
		return json.NewEncoder(file).Encode(record)
	})
}

func ensureUbuntuDocker(ctx context.Context, directory, operationID string) (observedDockerEngine, bool, error) {
	dockerInstaller.Lock()
	defer dockerInstaller.Unlock()
	var empty observedDockerEngine
	release, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return empty, false, err
	}
	if !strings.Contains("\n"+string(release)+"\n", "\nID=ubuntu\n") {
		return empty, false, errors.New("Docker package installation requires Ubuntu")
	}
	path := dockerInstallPath(directory)
	record, err := readDockerInstall(path)
	if err != nil {
		return empty, false, err
	}
	if record != nil && record.Removing {
		return empty, false, errors.New("Docker package removal is still being reconciled")
	}
	endpoint := dockerEndpoint{systemDockerSocket, "Docker"}
	if observed, err := observeDockerEndpoint(ctx, endpoint); err == nil && observed.NativeID != "" {
		return commitObservedDocker(path, record, observed)
	}
	_, existingDaemon := exec.LookPath("dockerd")
	_, existingClient := exec.LookPath("docker")
	if existingDaemon != nil && (record != nil || existingClient != nil) {
		if record == nil {
			record = &managedDockerInstall{OperationID: operationID}
			if err := writeDockerInstall(path, record); err != nil {
				return empty, false, err
			}
		}
		if err := aptDocker(ctx, "-o", "Acquire::Retries=1", "update"); err != nil {
			return empty, false, err
		}
		if err := aptDocker(ctx, "-o", "DPkg::Lock::Timeout=30", "install", "-y", ubuntuDockerPackage); err != nil {
			return empty, false, err
		}
	}
	start := []string{"start", "docker.service"}
	if record != nil {
		if err := runDeviceCommand(ctx, "systemctl", "daemon-reload"); err != nil {
			return empty, false, err
		}
		start = []string{"enable", "--now", "docker.socket", "docker.service"}
	}
	if err := runDeviceCommand(ctx, "systemctl", start...); err != nil {
		return empty, false, err
	}
	observed, err := waitForDockerEndpoint(ctx, endpoint)
	if err != nil || observed.NativeID == "" {
		return empty, false, errors.New("local Docker Engine did not report an identity")
	}
	return commitObservedDocker(path, record, observed)
}

func waitForDockerEndpoint(parent context.Context, endpoint dockerEndpoint) (observedDockerEngine, error) {
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	for {
		probe, stop := context.WithTimeout(ctx, time.Second)
		engine, err := observeDockerEndpoint(probe, endpoint)
		stop()
		if err == nil && engine.NativeID != "" && engine.Version != "" {
			return engine, nil
		}
		select {
		case <-ctx.Done():
			return observedDockerEngine{}, ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func commitObservedDocker(path string, record *managedDockerInstall, observed observedDockerEngine) (observedDockerEngine, bool, error) {
	if record == nil || (record.EngineID != "" && record.EngineID != observed.NativeID) {
		return observed, false, nil
	}
	if record.EngineID == "" {
		record.EngineID = observed.NativeID
		if err := writeDockerInstall(path, record); err != nil {
			return observedDockerEngine{}, false, err
		}
	}
	return observed, true, nil
}

func aptDocker(ctx context.Context, args ...string) error {
	command := exec.CommandContext(ctx, "apt-get", args...)
	command.Env = append(os.Environ(), "DEBIAN_FRONTEND=noninteractive")
	if err := command.Run(); err != nil {
		return fmt.Errorf("Ubuntu Docker package operation: %w", err)
	}
	return nil
}

func retireDockerForController(serviceContext context.Context, client devicechannel.Client, directory, requestID string) {
	if !relayID.MatchString(requestID) {
		return
	}
	ctx, cancel := context.WithTimeout(serviceContext, 95*time.Second)
	defer cancel()
	_ = client.Respond(ctx, requestID, 4096, func(data []byte) (any, error) {
		var input dockerRetirement
		if err := json.Unmarshal(data, &input); err != nil || !relayID.MatchString(input.OperationID) ||
			input.EngineID == "" || len(input.EngineID) > 128 {
			return map[string]string{"type": "retry"}, nil
		}
		dockerInstaller.Lock()
		defer dockerInstaller.Unlock()
		receiptPath := filepath.Join(directory, "managed-docker-retirement.json")
		if prior, err := os.ReadFile(receiptPath); err == nil {
			var saved dockerRetirement
			if json.Unmarshal(prior, &saved) == nil && saved.OperationID == input.OperationID && saved.EngineID == input.EngineID {
				if !saved.Finalized && finalizeDockerRetirement(directory, receiptPath, saved) != nil {
					return map[string]string{"type": "retry"}, nil
				}
				return map[string]string{"type": saved.Type}, nil
			}
		}
		installed, err := readDockerInstall(dockerInstallPath(directory))
		if err != nil {
			return map[string]string{"type": "retry"}, nil
		}
		if installed != nil && installed.EngineID == input.EngineID {
			input.InstallOperationID = installed.OperationID
		}
		result, err := retireDockerPackage(ctx, directory, input.EngineID)
		if err != nil {
			log.Printf("Docker retirement: %v", err)
		} else {
			input.Type = result
			err = saveDockerRetirement(receiptPath, input)
			if err == nil {
				err = finalizeDockerRetirement(directory, receiptPath, input)
			}
		}
		if err != nil {
			return map[string]string{"type": "retry"}, nil
		}
		return map[string]string{"type": result}, nil
	})
}

func saveDockerRetirement(path string, receipt dockerRetirement) error {
	return writeInstalledFile(path, 0600, func(file io.Writer) error {
		return json.NewEncoder(file).Encode(receipt)
	})
}

func finalizeDockerRetirement(directory, path string, receipt dockerRetirement) error {
	if receipt.InstallOperationID != "" {
		current, err := readDockerInstall(dockerInstallPath(directory))
		if err != nil {
			return err
		}
		if current != nil && current.OperationID == receipt.InstallOperationID && current.EngineID == receipt.EngineID {
			if err := forgetDockerInstall(directory, receipt.EngineID); err != nil {
				return err
			}
		}
	}
	receipt.Finalized = true
	return saveDockerRetirement(path, receipt)
}

func retireManagedDocker(parent context.Context, directory string) error {
	dockerInstaller.Lock()
	defer dockerInstaller.Unlock()
	ctx, cancel := context.WithTimeout(parent, 90*time.Second)
	defer cancel()
	if _, err := retireDockerPackage(ctx, directory, ""); err != nil {
		return err
	}
	if err := forgetDockerInstall(directory, ""); err != nil {
		return err
	}
	return removeDeviceFile(filepath.Join(directory, "managed-docker-retirement.json"))
}

func forgetDockerInstall(directory, engineID string) error {
	path := dockerInstallPath(directory)
	record, err := readDockerInstall(path)
	if err != nil || record == nil {
		return err
	}
	if engineID != "" && record.EngineID != engineID {
		return nil
	}
	return removeDeviceFile(path)
}

func retireDockerPackage(ctx context.Context, directory, engineID string) (string, error) {
	path := dockerInstallPath(directory)
	record, err := readDockerInstall(path)
	if err != nil {
		return "", err
	}
	if record == nil || (engineID != "" && record.EngineID != engineID) {
		return "retained", nil
	}
	endpoint := dockerEndpoint{systemDockerSocket, "Docker"}
	probe, stop := context.WithTimeout(ctx, 5*time.Second)
	observed, probeErr := observeDockerEndpoint(probe, endpoint)
	stop()
	if probeErr == nil && (observed.NativeID != record.EngineID || !dockerIsUnused(ctx)) {
		log.Print("Docker Engine retained because it has a different identity or is in use")
		return "retained", nil
	}
	if !record.Removing {
		if probeErr != nil || record.EngineID == "" {
			if engineID != "" {
				return "", errors.New("Docker Engine idle state is unavailable")
			}
			return "retained", nil
		}
		record.Removing = true
		if err := writeDockerInstall(path, record); err != nil {
			return "", err
		}
	}
	if _, err := exec.LookPath("dockerd"); err == nil {
		// Stop both units together so the socket cannot start a new daemon.
		if err := runDeviceCommand(ctx, "systemctl", "stop", "docker.socket", "docker.service"); err != nil {
			return "", err
		}
		if err := runDeviceCommand(ctx, "systemctl", "disable", "docker.socket", "docker.service"); err != nil {
			return "", err
		}
		if err := aptDocker(ctx, "-o", "DPkg::Lock::Timeout=30", "remove", "-y", ubuntuDockerPackage); err != nil {
			return "", err
		}
	}
	if err := runDeviceCommand(ctx, "systemctl", "daemon-reload"); err != nil {
		return "", err
	}
	if _, err := exec.LookPath("dockerd"); err == nil {
		return "", errors.New("Docker daemon is still installed")
	}
	return "removed", nil
}

func dockerIsUnused(ctx context.Context) bool {
	run := func(args ...string) (string, error) {
		return deviceCommandOutput(ctx, "docker", append([]string{"--host", "unix://" + systemDockerSocket}, args...)...)
	}
	for _, command := range [][]string{{"container", "ls", "-aq"}, {"volume", "ls", "-q"}} {
		if output, err := run(command...); err != nil || output != "" {
			return false
		}
	}
	networks, err := run("network", "ls", "--format", "{{.Name}}")
	if err != nil {
		return false
	}
	for _, name := range strings.Fields(networks) {
		if name != "bridge" && name != "host" && name != "none" {
			return false
		}
	}
	return true
}
