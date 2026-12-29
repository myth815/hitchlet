package host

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

	"github.com/shirou/gopsutil/v4/cpu"
)

type ACRecoveryMode string

const (
	ACRecoveryUnknown   ACRecoveryMode = ""
	ACRecoveryAlways    ACRecoveryMode = "always"
	ACRecoveryLastState ACRecoveryMode = "lastState"
	ACRecoveryOff       ACRecoveryMode = "off"
)

type WolInterface struct {
	Name        string `json:"name"`
	MAC         string `json:"macAddress"`
	Address     string `json:"address"`
	Prefix      int    `json:"prefix"`
	ControlPath bool   `json:"controlPath,omitempty"`
	Wireless    bool   `json:"wireless,omitempty"`
	Magic       *bool  `json:"magic,omitempty"`
	Shutdown    *bool  `json:"shutdown,omitempty"`
}

type DockerEngine struct {
	ContainerOS   string `json:"containerOS,omitempty"`
	SystemPackage bool   `json:"systemPackage,omitempty"`
	NativeID      string `json:"nativeId"`
	Version       string `json:"version"`
	Source        string `json:"source"`
}

type EngineInventory struct {
	Backends      []string       `json:"backends"`
	DockerEngines []DockerEngine `json:"dockerEngines,omitempty"`
}

type DeviceInventory struct {
	Name          string         `json:"name"`
	OS            string         `json:"os"`
	Version       string         `json:"version"`
	Architecture  string         `json:"architecture"`
	CPU           string         `json:"cpu"`
	PhysicalCores int            `json:"physicalCores,omitempty"`
	LogicalCPU    int            `json:"logicalCpu"`
	MemoryMiB     uint64         `json:"memoryMiB"`
	DiskMiB       uint64         `json:"diskMiB"`
	ACRecovery    ACRecoveryMode `json:"acRecovery,omitempty"`
	WolInterfaces []WolInterface `json:"wolInterfaces,omitempty"`
	Addresses     []string       `json:"addresses"`
	CollectedAt   string         `json:"collectedAt"`
	EngineInventory
}

// MarkControlPath keeps the connected interface in the bounded registration frame.
func (inv *DeviceInventory) MarkControlPath(ip net.IP) {
	rows := inv.WolInterfaces
	for i := range rows {
		rows[i].ControlPath = ip.Equal(net.ParseIP(rows[i].Address))
	}
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].ControlPath && !rows[j].ControlPath })
	if len(rows) > 16 {
		inv.WolInterfaces = rows[:16]
	}
}

type Dependencies struct {
	DockerEngines  func(context.Context) []DockerEngine
	VMEngine       func(context.Context) string
	PowerInventory func(context.Context) (ACRecoveryMode, []WolInterface)
}

func ObserveEngineInventory(ctx context.Context, deps Dependencies) EngineInventory {
	engines := EngineInventory{Backends: []string{}}
	if deps.DockerEngines != nil {
		engines.DockerEngines = deps.DockerEngines(ctx)
	}
	if len(engines.DockerEngines) > 0 {
		engines.Backends = append(engines.Backends, "docker")
	}
	if deps.VMEngine != nil {
		if vm := deps.VMEngine(ctx); vm != "" {
			engines.Backends = append(engines.Backends, vm)
		}
	}
	return engines
}

func commandOutput(ctx context.Context, name string, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func CollectDeviceInventory(ctx context.Context, deps Dependencies) (DeviceInventory, error) {
	name, err := os.Hostname()
	if err != nil {
		return DeviceInventory{}, err
	}
	inventory := DeviceInventory{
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
	if cores, err := cpu.CountsWithContext(ctx, false); err == nil && cores > 0 {
		inventory.PhysicalCores = cores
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
	inventory.EngineInventory = observeHelloEngines(ctx, deps, inventory.OS)
	if deps.PowerInventory != nil {
		inventory.ACRecovery, inventory.WolInterfaces = deps.PowerInventory(ctx)
	}
	return inventory, nil
}

func observeHelloEngines(ctx context.Context, deps Dependencies, platform string) EngineInventory {
	if platform == "windows" {
		// Windows Server's optional role query can consume the whole hello deadline.
		// Report it from authenticated sync after native host registration.
		deps.VMEngine = nil
	}
	return ObserveEngineInventory(ctx, deps)
}

func ObserveEngineChanges(ctx context.Context, deps Dependencies, reports chan<- EngineInventory) {
	observeEngineChanges(ctx, deps, reports, runtime.GOOS)
}

func observeEngineChanges(ctx context.Context, deps Dependencies, reports chan<- EngineInventory, platform string) {
	if platform == "windows" && !reportEngineInventory(ctx, deps, reports) {
		return
	}
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !reportEngineInventory(ctx, deps, reports) {
				return
			}
		}
	}
}

func reportEngineInventory(ctx context.Context, deps Dependencies, reports chan<- EngineInventory) bool {
	probe, stop := context.WithTimeout(ctx, 10*time.Second)
	inventory := ObserveEngineInventory(probe, deps)
	stop()
	select {
	case reports <- inventory:
		return true
	case <-ctx.Done():
		return false
	}
}
