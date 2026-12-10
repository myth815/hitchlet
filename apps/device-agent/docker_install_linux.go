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

type dockerInstallReceipt struct {
	Type     string `json:"type"`
	NativeID string `json:"nativeId,omitempty"`
	Version  string `json:"version,omitempty"`
	Managed  *bool  `json:"managed,omitempty"`
}

func installDockerForController(serviceContext context.Context, client devicechannel.Client, directory, requestID, operationID string) {
	if !relayID.MatchString(requestID) || !relayID.MatchString(operationID) {
		return
	}
	ctx, cancel := context.WithTimeout(serviceContext, 4*time.Minute)
	defer cancel()
	engine, managed, err := ensureUbuntuDocker(ctx, directory, operationID)
	receipt := dockerInstallReceipt{Type: "failed"}
	if err == nil {
		receipt = dockerInstallReceipt{Type: "ready", NativeID: engine.NativeID, Version: engine.Version, Managed: &managed}
	} else {
		log.Printf("Docker install: %v", err)
	}
	_ = client.SendReceipt(ctx, dockerStreamPath(requestID), receipt)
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

func retireManagedDocker(parent context.Context, directory string) error {
	dockerInstaller.Lock()
	defer dockerInstaller.Unlock()
	path := dockerInstallPath(directory)
	record, err := readDockerInstall(path)
	if err != nil || record == nil {
		return err
	}
	ctx, cancel := context.WithTimeout(parent, 90*time.Second)
	defer cancel()
	endpoint := dockerEndpoint{systemDockerSocket, "Docker"}
	observed, err := observeDockerEndpoint(ctx, endpoint)
	if err == nil && (observed.NativeID != record.EngineID || !dockerIsUnused(ctx)) {
		log.Print("Docker Engine retained because it has a different identity or is in use")
		return removeDeviceFile(path)
	}
	if !record.Removing {
		if err != nil || record.EngineID == "" {
			log.Print("Docker Engine retained because its idle state could not be confirmed")
			return removeDeviceFile(path)
		}
		record.Removing = true
		if err := writeDockerInstall(path, record); err != nil {
			return err
		}
	}
	if _, err := exec.LookPath("dockerd"); err == nil {
		// Stop the socket and the daemon as one systemd transaction before
		// dpkg removes the units. Otherwise the socket can retain its listener.
		if err := runDeviceCommand(ctx, "systemctl", "stop", "docker.socket", "docker.service"); err != nil {
			return err
		}
		if err := runDeviceCommand(ctx, "systemctl", "disable", "docker.socket", "docker.service"); err != nil {
			return err
		}
		if err := aptDocker(ctx, "-o", "DPkg::Lock::Timeout=30", "remove", "-y", ubuntuDockerPackage); err != nil {
			return err
		}
	}
	if err := runDeviceCommand(ctx, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	return removeDeviceFile(path)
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
