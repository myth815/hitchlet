package host

import (
	"context"
	"encoding/json"
	"net"
	"reflect"
	"runtime"
	"sort"
	"testing"
	"time"
)

func TestBootIdentityTracksOSRestartNotServiceReconnect(t *testing.T) {
	const boot = "2026-12-25T09:56:11.0000000Z"
	first := bootIdentityFromTime(boot)
	if !bootIDPattern.MatchString(first) || first != bootIdentityFromTime(boot) {
		t.Fatal("expected a stable boot UUID across reconnects")
	}
	if first == bootIdentityFromTime("2026-12-25T09:59:11.0000000Z") || bootIdentityFromTime("") != "" {
		t.Fatal("expected a new identity only with a new OS boot time")
	}
}

func TestObserveEngineInventoryInjectsDependencies(t *testing.T) {
	engines := ObserveEngineInventory(context.Background(), Dependencies{})
	if engines.Backends == nil || len(engines.Backends) != 0 || engines.DockerEngines != nil {
		t.Fatalf("empty dependencies: %+v", engines)
	}

	docker := []DockerEngine{{
		ContainerOS: "linux", SystemPackage: true,
		NativeID: "engine-1", Version: "29.9.3", Source: "Docker",
	}}
	var dockerCalls, vmCalls int
	type contextKey struct{}
	ctx := context.WithValue(context.Background(), contextKey{}, "inventory")
	deps := Dependencies{
		DockerEngines: func(ctx context.Context) []DockerEngine {
			dockerCalls++
			if ctx.Value(contextKey{}) != "inventory" {
				t.Errorf("docker dependencies received wrong context")
			}
			return docker
		},
		VMEngine: func(ctx context.Context) string {
			vmCalls++
			if ctx.Value(contextKey{}) != "inventory" {
				t.Errorf("VM dependencies received wrong context")
			}
			return "tart"
		},
	}

	engines = ObserveEngineInventory(ctx, deps)
	if dockerCalls != 1 || vmCalls != 1 {
		t.Fatalf("dependency calls: docker=%d vm=%d", dockerCalls, vmCalls)
	}
	want := EngineInventory{Backends: []string{"docker", "tart"}, DockerEngines: docker}
	if !reflect.DeepEqual(engines, want) {
		t.Fatalf("got %+v, want %+v", engines, want)
	}

	engines = ObserveEngineInventory(context.Background(), Dependencies{
		DockerEngines: func(context.Context) []DockerEngine { return nil },
		VMEngine:      func(context.Context) string { return "hyperv" },
	})
	if !reflect.DeepEqual(engines, EngineInventory{Backends: []string{"hyperv"}}) {
		t.Fatalf("VM-only engines: %+v", engines)
	}

	engines = ObserveEngineInventory(context.Background(), Dependencies{
		DockerEngines: func(context.Context) []DockerEngine { return docker },
	})
	if !reflect.DeepEqual(engines, EngineInventory{Backends: []string{"docker"}, DockerEngines: docker}) {
		t.Fatalf("Docker-only engines: %+v", engines)
	}
}

func TestCollectDeviceInventoryInjectsDependencies(t *testing.T) {
	magic := true
	powerRows := []WolInterface{{
		Name: "eth0", MAC: "02:b4:11:11:11:11", Address: "192.168.21.5", Prefix: 24, Magic: &magic,
	}}
	docker := []DockerEngine{{
		ContainerOS: "linux", SystemPackage: true,
		NativeID: "engine-1", Version: "29.9.3", Source: "Docker",
	}}
	var dockerCalls, vmCalls, powerCalls int
	deps := Dependencies{
		DockerEngines: func(context.Context) []DockerEngine {
			dockerCalls++
			return docker
		},
		VMEngine: func(context.Context) string {
			vmCalls++
			return "tart"
		},
		PowerInventory: func(context.Context) (ACRecoveryMode, []WolInterface) {
			powerCalls++
			return ACRecoveryLastState, powerRows
		},
	}
	inventory, err := CollectDeviceInventory(context.Background(), deps)
	if err != nil {
		t.Fatal(err)
	}
	expectedVMCalls := 1
	expectedBackends := []string{"docker", "tart"}
	if runtime.GOOS == "windows" {
		expectedVMCalls = 0
		expectedBackends = []string{"docker"}
	}
	if dockerCalls != 1 || vmCalls != expectedVMCalls || powerCalls != 1 {
		t.Fatalf("dependency calls: docker=%d vm=%d power=%d", dockerCalls, vmCalls, powerCalls)
	}
	if inventory.Name == "" || inventory.LogicalCPU == 0 || inventory.MemoryMiB == 0 || inventory.Version == "" {
		t.Fatalf("incomplete inventory: %+v", inventory)
	}
	if inventory.OS != map[string]string{"darwin": "macos", "linux": "linux", "windows": "windows"}[runtime.GOOS] {
		t.Fatalf("unexpected OS %q for %q", inventory.OS, runtime.GOOS)
	}
	if inventory.Architecture != runtime.GOARCH || inventory.CPU == "" {
		t.Fatalf("unexpected architecture/cpu: %+v", inventory)
	}
	if _, err := time.Parse(time.RFC3339Nano, inventory.CollectedAt); err != nil {
		t.Fatalf("CollectedAt %q: %v", inventory.CollectedAt, err)
	}
	if inventory.Addresses == nil || !sort.StringsAreSorted(inventory.Addresses) || len(inventory.Addresses) > 64 {
		t.Fatalf("unexpected addresses: %+v", inventory.Addresses)
	}
	for _, address := range inventory.Addresses {
		ip := net.ParseIP(address)
		if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
			t.Fatalf("unexpected address %q", address)
		}
	}
	if !reflect.DeepEqual(inventory.EngineInventory, EngineInventory{Backends: expectedBackends, DockerEngines: docker}) {
		t.Fatalf("unexpected engine inventory: %+v", inventory.EngineInventory)
	}
	if inventory.ACRecovery != ACRecoveryLastState || !reflect.DeepEqual(inventory.WolInterfaces, powerRows) {
		t.Fatalf("unexpected power inventory: %+v %+v", inventory.ACRecovery, inventory.WolInterfaces)
	}
}

func TestWindowsHelloEngineObservationDoesNotWaitForHyperV(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	hypervStarted := make(chan struct{}, 1)
	finishHyperV := make(chan struct{})
	docker := []DockerEngine{{NativeID: "docker-fixture", Version: "29.5.2", Source: "Docker"}}
	deps := Dependencies{
		DockerEngines: func(context.Context) []DockerEngine { return docker },
		VMEngine: func(ctx context.Context) string {
			hypervStarted <- struct{}{}
			select {
			case <-finishHyperV:
				return "hyperv"
			case <-ctx.Done():
				return ""
			}
		},
	}
	// The hello collects the native Docker evidence while the optional role is pending.
	hello := make(chan EngineInventory, 1)
	go func() { hello <- observeHelloEngines(ctx, deps, "windows") }()
	select {
	case observed := <-hello:
		if !reflect.DeepEqual(observed, EngineInventory{Backends: []string{"docker"}, DockerEngines: docker}) {
			t.Fatalf("Windows hello reported unobserved Hyper-V or lost Docker facts: %+v", observed)
		}
	case <-hypervStarted:
		t.Fatal("the Windows hello started the blocking Hyper-V role query")
	case <-time.After(3 * time.Second):
		t.Fatal("the Windows hello did not return engine facts")
	}
	// The existing authenticated session starts the ordinary observation worker.
	reports := make(chan EngineInventory, 1)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		observeEngineChanges(ctx, deps, reports, "windows")
	}()
	select {
	case <-hypervStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("the post-hello observation did not start immediately")
	}
	select {
	case observed := <-reports:
		t.Fatalf("reported unfinished Hyper-V observation: %+v", observed)
	default:
	}
	close(finishHyperV)
	select {
	case observed := <-reports:
		if !reflect.DeepEqual(observed, EngineInventory{Backends: []string{"docker", "hyperv"}, DockerEngines: docker}) {
			t.Fatalf("the observer lost verified Hyper-V or Docker evidence: %+v", observed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the observer did not publish the completed probe")
	}
	cancel()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("the observer outlived the device session")
	}
}

func TestMarkControlPathKeepsControlSubnetAndUnknownDriverStatus(t *testing.T) {
	var inventory DeviceInventory
	for i := 0; i < 22; i++ {
		inventory.WolInterfaces = append(inventory.WolInterfaces, WolInterface{
			Name: "eth0", MAC: "02:b4:11:11:11:11",
			Address: net.IPv4(192, 168, byte(i), 5).String(), Prefix: 24,
		})
	}
	inventory.MarkControlPath(net.ParseIP("192.168.21.5"))
	if len(inventory.WolInterfaces) != 16 || inventory.WolInterfaces[0].Address != "192.168.21.5" ||
		!inventory.WolInterfaces[0].ControlPath || inventory.WolInterfaces[1].ControlPath {
		t.Fatalf("wrong control subnet: %+v", inventory.WolInterfaces)
	}
	data, err := json.Marshal(inventory.WolInterfaces[0])
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"magic", "shutdown"} {
		if _, ok := fields[field]; ok {
			t.Fatalf("invented evidence %q", field)
		}
	}
}
