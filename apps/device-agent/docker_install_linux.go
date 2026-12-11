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
	Uninstall          bool   `json:"uninstall,omitempty"`
	Removing           bool   `json:"removing,omitempty"`
	Package            string `json:"package,omitempty"`
	Executable         string `json:"executable,omitempty"`
}

type dockerInstallReceipt struct {
	Type     string `json:"type"`
	NativeID string `json:"nativeId,omitempty"`
	Version  string `json:"version,omitempty"`
	Managed  *bool  `json:"managed,omitempty"`
	Issue    string `json:"issue,omitempty"`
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
			result := dockerInstallReceipt{Type: "failed"}
			var conflict dockerInstallConflict
			if errors.As(err, &conflict) {
				result.Issue = string(conflict)
			}
			return result, nil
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
	if record != nil && (record.Removing || pendingManagedDockerRemoval(directory, record) != nil) {
		return empty, false, errors.New("Docker package removal is still being reconciled")
	}
	endpoint := dockerEndpoint{systemDockerSocket, "Docker"}
	if observed, err := observeDockerEndpoint(ctx, endpoint); err == nil && observed.NativeID != "" {
		return commitObservedDocker(path, record, observed)
	}
	if _, err := inspectDockerContainerd(ctx); err != nil {
		return empty, false, err
	}
	if !ubuntuDockerPackageInstalled(ctx) {
		if err := checkUbuntuDockerPackagePaths(ctx); err != nil {
			return empty, false, err
		}
		if err := aptDocker(ctx, "-o", "Acquire::Retries=1", "update"); err != nil {
			return empty, false, err
		}
		sharedRuntime, err := inspectDockerContainerd(ctx)
		if err != nil {
			return empty, false, err
		}
		if err := checkUbuntuDockerPackagePlan(ctx, sharedRuntime); err != nil {
			return empty, false, err
		}
		if record == nil {
			record = &managedDockerInstall{OperationID: operationID}
			if err := writeDockerInstall(path, record); err != nil {
				return empty, false, err
			}
		}
		if err := aptDocker(ctx, "-o", "DPkg::Lock::Timeout=30", "--no-remove", "install", "-y", ubuntuDockerPackage); err != nil {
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

func ubuntuDockerPackageInstalled(ctx context.Context) bool {
	for _, name := range []string{ubuntuDockerPackage, "docker-ce"} {
		status, err := deviceCommandOutput(ctx, "dpkg-query", "-W", "-f=${db:Status-Status}", name)
		if err == nil && status == "installed" {
			return true
		}
	}
	return false
}

func checkUbuntuDockerPackagePaths(ctx context.Context) error {
	for _, path := range []string{"/usr/bin/docker", "/usr/bin/dockerd", "/etc/systemd/system/docker.service", "/etc/systemd/system/docker.socket"} {
		if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return err
		}
		owner, err := deviceCommandOutput(ctx, "dpkg-query", "-S", path)
		name, _, _ := strings.Cut(owner, ":")
		if err != nil || name != ubuntuDockerPackage {
			return dockerPackageConflict
		}
	}
	return nil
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
		if !input.Uninstall {
			return map[string]string{"type": "retained"}, nil
		}
		dockerInstaller.Lock()
		defer dockerInstaller.Unlock()
		receiptPath := filepath.Join(directory, "managed-docker-retirement.json")
		if prior, err := os.ReadFile(receiptPath); err == nil {
			var saved dockerRetirement
			if json.Unmarshal(prior, &saved) == nil && saved.OperationID == input.OperationID && saved.EngineID == input.EngineID && saved.Uninstall == input.Uninstall {
				input = saved
				if saved.Type != "" && !saved.Finalized && finalizeDockerRetirement(directory, receiptPath, saved) != nil {
					return map[string]string{"type": "retry"}, nil
				}
				if saved.Type != "" {
					return map[string]string{"type": saved.Type}, nil
				}
			}
		}
		installed, err := readDockerInstall(dockerInstallPath(directory))
		if err != nil {
			return map[string]string{"type": "retry"}, nil
		}
		if installed != nil && installed.EngineID == input.EngineID {
			if input.Removing && input.InstallOperationID != installed.OperationID {
				return map[string]string{"type": "retained"}, nil
			}
			input.InstallOperationID = installed.OperationID
		}
		result, err := removeSelectedDocker(ctx, receiptPath, &input)
		if result == "retained" && err == nil {
			return map[string]string{"type": result}, nil
		}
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
	record, err := readDockerInstall(dockerInstallPath(directory))
	if err != nil {
		return err
	}
	receiptPath := filepath.Join(directory, "managed-docker-retirement.json")
	if record != nil && record.EngineID != "" {
		request := dockerRetirement{
			OperationID:        record.OperationID,
			EngineID:           record.EngineID,
			InstallOperationID: record.OperationID,
			Uninstall:          true,
		}
		if pending := pendingManagedDockerRemoval(directory, record); pending != nil {
			request = *pending
		}
		probe, stop := context.WithTimeout(ctx, 5*time.Second)
		info, probeErr := readLocalDockerInfo(probe, systemDockerSocket)
		stop()
		if request.Removing || (probeErr == nil && info.ID == request.EngineID) {
			if _, err := removeSelectedDocker(ctx, receiptPath, &request); err != nil {
				return err
			}
		}
	}
	if err := forgetDockerInstall(directory, ""); err != nil {
		return err
	}
	return removeDeviceFile(receiptPath)
}

func pendingManagedDockerRemoval(directory string, record *managedDockerInstall) *dockerRetirement {
	data, err := os.ReadFile(filepath.Join(directory, "managed-docker-retirement.json"))
	var receipt dockerRetirement
	if err != nil || json.Unmarshal(data, &receipt) != nil || !receipt.Uninstall || !receipt.Removing || receipt.Type != "" ||
		receipt.EngineID != record.EngineID || receipt.InstallOperationID != record.OperationID {
		return nil
	}
	return &receipt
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

func dockerIsUnused(ctx context.Context) bool {
	run := func(args ...string) (string, error) {
		return deviceCommandOutput(ctx, "/usr/bin/docker", append([]string{"--host", "unix://" + systemDockerSocket}, args...)...)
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
