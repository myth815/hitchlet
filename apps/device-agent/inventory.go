package main

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"time"
)

type deviceInventory struct {
	Name          string                 `json:"name"`
	OS            string                 `json:"os"`
	Version       string                 `json:"version"`
	Architecture  string                 `json:"architecture"`
	CPU           string                 `json:"cpu"`
	LogicalCPU    int                    `json:"logicalCpu"`
	MemoryMiB     uint64                 `json:"memoryMiB"`
	DiskMiB       uint64                 `json:"diskMiB"`
	Addresses     []string               `json:"addresses"`
	Backends      []string               `json:"backends"`
	CollectedAt   string                 `json:"collectedAt"`
	DockerEngines []observedDockerEngine `json:"dockerEngines,omitempty"`
}

func deviceCommandOutput(ctx context.Context, name string, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func collectDeviceInventory(ctx context.Context) (deviceInventory, error) {
	name, err := os.Hostname()
	if err != nil {
		return deviceInventory{}, err
	}
	inventory := deviceInventory{
		Name: name, OS: runtime.GOOS, Architecture: runtime.GOARCH,
		LogicalCPU: runtime.NumCPU(), CPU: runtime.GOARCH,
		Addresses: []string{}, Backends: []string{},
		CollectedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	if inventory.OS == "darwin" {
		inventory.OS = "macos"
	}
	if err := readNativeInventory(ctx, &inventory); err != nil {
		return inventory, err
	}
	if inventory.MemoryMiB == 0 || inventory.Version == "" {
		return inventory, errors.New("could not read native inventory")
	}
	addresses, _ := net.InterfaceAddrs()
	for _, address := range addresses {
		ip, _, err := net.ParseCIDR(address.String())
		if err == nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
			inventory.Addresses = append(inventory.Addresses, ip.String())
		}
	}
	sort.Strings(inventory.Addresses)
	if len(inventory.Addresses) > 64 {
		inventory.Addresses = inventory.Addresses[:64]
	}
	inventory.DockerEngines = observeDockerEngines(ctx)
	if len(inventory.DockerEngines) > 0 {
		inventory.Backends = append(inventory.Backends, "docker")
	}
	return inventory, nil
}
