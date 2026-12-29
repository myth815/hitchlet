package host

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"reflect"
	"runtime"
	"sort"
	"sync/atomic"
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
		VMEngine: func(ctx context.Context) (string, error) {
			vmCalls++
			if ctx.Value(contextKey{}) != "inventory" {
				t.Errorf("VM dependencies received wrong context")
			}
			return "tart", nil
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
		VMEngine:      func(context.Context) (string, error) { return "hyperv", nil },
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
		VMEngine: func(context.Context) (string, error) {
			vmCalls++
			return "tart", nil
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
		VMEngine: func(ctx context.Context) (string, error) {
			hypervStarted <- struct{}{}
			select {
			case <-finishHyperV:
				return "hyperv", nil
			case <-ctx.Done():
				return "", ctx.Err()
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
}

func TestWindowsRoleObservationCompletesAfterSlowNativeProbe(t *testing.T) {
	for _, delay := range []time.Duration{12 * time.Second, 24 * time.Second} {
		t.Run(delay.String(), func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithCancel(t.Context())
			t.Cleanup(cancel)
			var calls atomic.Int32
			deps := Dependencies{
				DockerEngines: func(context.Context) []DockerEngine {
					return []DockerEngine{{NativeID: "docker-fixture"}}
				},
				VMEngine: func(ctx context.Context) (string, error) {
					calls.Add(1)
					timer := time.NewTimer(delay)
					defer timer.Stop()
					select {
					case <-timer.C:
						return "hyperv", nil
					case <-ctx.Done():
						return "", ctx.Err()
					}
				},
			}
			reports := make(chan EngineObservation)
			ticks := make(chan time.Time, 1)
			done := make(chan struct{})
			go func() {
				defer close(done)
				observeEngineChanges(ctx, deps, reports, "windows", ticks)
			}()
			for i := 0; i < 2; i++ {
				select {
				case observed := <-reports:
					if observed.HyperVRole != HyperVUnobserved || observed.Engines == nil ||
						!reflect.DeepEqual(observed.Engines.Backends, []string{"docker"}) {
						t.Fatalf("pending Hyper-V interfered with Docker: %+v", observed)
					}
				case <-time.After(3 * time.Second):
					t.Fatal("slow role query blocked independent Docker reporting")
				}
				if i == 0 {
					ticks <- time.Now()
				}
			}
			select {
			case observed := <-reports:
				if observed.HyperVRole != HyperVEnabled || observed.Engines != nil {
					t.Fatalf("expected independent Hyper-V success, got %+v", observed)
				}
				if count := calls.Load(); count != 1 {
					t.Fatalf("started %d native role queries while one was pending", count)
				}
			case <-time.After(delay + 5*time.Second):
				t.Fatal("the observer discarded a successful slow native probe")
			}
			cancel()
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("the observer outlived its connection")
			}
		})
	}
}

func TestWindowsRoleObservationHandlesFailureCancellationAndReconnect(t *testing.T) {
	var calls atomic.Int32
	probeBlocked := make(chan struct{})
	probeReleased := make(chan struct{})
	deps := Dependencies{
		VMEngine: func(ctx context.Context) (string, error) {
			switch calls.Add(1) {
			case 1:
				return "", errors.New("native provider failed")
			case 2:
				close(probeBlocked)
				<-ctx.Done()
				close(probeReleased)
				// A delayed success returned as the connection was lost.
				return "hyperv", nil
			default:
				return "", nil
			}
		},
	}
	start := func() (context.CancelFunc, chan EngineObservation, chan time.Time, <-chan struct{}) {
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)
		reports := make(chan EngineObservation, 4)
		ticks := make(chan time.Time, 1)
		stopped := make(chan struct{})
		go func() {
			defer close(stopped)
			observeEngineChanges(ctx, deps, reports, "windows", ticks)
		}()
		return cancel, reports, ticks, stopped
	}
	next := func(reports <-chan EngineObservation) EngineObservation {
		t.Helper()
		select {
		case observed := <-reports:
			return observed
		case <-time.After(3 * time.Second):
			t.Fatal("missing engine observation")
			return EngineObservation{}
		}
	}
	cancel, reports, ticks, done := start()
	if report := next(reports); report.HyperVRole != HyperVUnobserved || report.Engines == nil {
		t.Fatalf("failed role query was emitted as conclusive: %+v", report)
	}
	// The request/result select may still be delivering the failed result when
	// the first tick arrives. Continue normal ticks until a new query starts.
	clock := time.NewTicker(10 * time.Millisecond)
	defer clock.Stop()
	timeout := time.NewTimer(3 * time.Second)
	defer timeout.Stop()
retry:
	for {
		select {
		case <-probeBlocked:
			break retry
		case <-clock.C:
			select {
			case ticks <- time.Now():
			default:
			}
		case report := <-reports:
			if report.HyperVRole != HyperVUnobserved || report.Engines == nil {
				t.Fatalf("failed role query was emitted as conclusive: %+v", report)
			}
		case <-timeout.C:
			t.Fatal("failed query blocked future observation")
		}
	}
	cancel()
	select {
	case <-done:
		select {
		case <-probeReleased:
		default:
			t.Fatal("the connection returned before the probe stopped")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("session cancellation did not reap the pending role query")
	}
	for len(reports) != 0 {
		if report := <-reports; report.HyperVRole != HyperVUnobserved {
			t.Fatalf("a cancelled probe published a definitive result: %+v", report)
		}
	}

	cancel, reports, _, done = start()
	if report := next(reports); report.HyperVRole != HyperVUnobserved {
		t.Fatalf("reconnected report omitted partial evidence marker: %+v", report)
	}
	if report := next(reports); report.HyperVRole != HyperVDisabled || report.Engines != nil {
		t.Fatalf("confirmed disabled role was not published: %+v", report)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("the reconnected observer did not stop")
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
