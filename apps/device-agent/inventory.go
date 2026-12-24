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
	Name          string         `json:"name"`
	OS            string         `json:"os"`
	Version       string         `json:"version"`
	Architecture  string         `json:"architecture"`
	CPU           string         `json:"cpu"`
	LogicalCPU    int            `json:"logicalCpu"`
	MemoryMiB     uint64         `json:"memoryMiB"`
	DiskMiB       uint64         `json:"diskMiB"`
	ACRecovery    acRecoveryMode `json:"acRecovery,omitempty"`
	WolInterfaces []wolInterface `json:"wolInterfaces,omitempty"`
	Addresses     []string       `json:"addresses"`
	CollectedAt   string         `json:"collectedAt"`
	engineInventory
}

type engineInventory struct {
	Backends      []string               `json:"backends"`
	DockerEngines []observedDockerEngine `json:"dockerEngines,omitempty"`
}

func observeEngineInventory(ctx context.Context) engineInventory {
	engines := engineInventory{
		Backends:      []string{},
		DockerEngines: observeDockerEngines(ctx),
	}
	if len(engines.DockerEngines) > 0 {
		engines.Backends = append(engines.Backends, "docker")
	}
	if vm := observeVMEngine(ctx); vm != "" {
		engines.Backends = append(engines.Backends, vm)
	}
	return engines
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
		Addresses:   []string{},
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
	inventory.engineInventory = observeEngineInventory(ctx)
	inventory.collectPowerInventory(ctx)
	return inventory, nil
}

func observeEngineChanges(ctx context.Context, reports chan<- engineInventory) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			probe, stop := context.WithTimeout(ctx, 10*time.Second)
			inventory := observeEngineInventory(probe)
			stop()
			select {
			case reports <- inventory:
			case <-ctx.Done():
				return
			}
		}
	}
}
