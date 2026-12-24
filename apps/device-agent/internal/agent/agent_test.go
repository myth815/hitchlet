package agent

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func TestDeviceStateError(t *testing.T) {
	for _, tc := range []struct {
		name  string
		state deviceState
		want  string
	}{
		{"valid", deviceState{Type: "state", MachineID: "machine-1"}, ""},
		{"incomplete", deviceState{Type: "state"}, "Controller returned an incomplete device state"},
		{"retired", deviceState{Type: "retired"}, "this device registration was retired"},
		{"denied", deviceState{Type: "denied"}, "Controller rejected the installed device identity"},
		{"unknown", deviceState{Type: "sync"}, "Controller returned an unknown device message"},
		{"empty", deviceState{}, "Controller returned an unknown device message"},
	} {
		err := deviceStateError(tc.state)
		if tc.want == "" {
			if err != nil {
				t.Errorf("%s: got %v, want nil", tc.name, err)
			}
			continue
		}
		if err == nil || err.Error() != tc.want {
			t.Errorf("%s: got %v, want %q", tc.name, err, tc.want)
		}
		if tc.state.Type == "retired" && !errors.Is(err, errDeviceRetired) {
			t.Errorf("%s: retired error is not errDeviceRetired", tc.name)
		}
	}
}

func TestNextDeviceSync(t *testing.T) {
	if got := nextDeviceSync(nil, time.Now()); got != deviceSyncInterval {
		t.Fatalf("nil profile: got %v, want %v", got, deviceSyncInterval)
	}
	for _, interval := range []int{-1, 0, 61, 120} {
		profile := &deviceProfileSettings{IntervalSeconds: interval}
		if got := nextDeviceSync(profile, time.Now().Add(5*time.Second)); got != deviceSyncInterval {
			t.Errorf("interval %d: got %v, want %v", interval, got, deviceSyncInterval)
		}
	}
	for _, interval := range []int{1, 10, 60} {
		profile := &deviceProfileSettings{IntervalSeconds: interval}
		if got := nextDeviceSync(profile, time.Now().Add(-time.Second)); got != 0 {
			t.Errorf("interval %d past sample: got %v, want 0", interval, got)
		}
	}
	profile := &deviceProfileSettings{IntervalSeconds: 30}
	if got := nextDeviceSync(profile, time.Now().Add(30*time.Second)); got != deviceSyncInterval {
		t.Fatalf("future sample beyond sync interval: got %v, want %v", got, deviceSyncInterval)
	}
	profile = &deviceProfileSettings{IntervalSeconds: 60}
	if got := nextDeviceSync(profile, time.Now().Add(5*time.Second)); got <= 0 || got > 5*time.Second {
		t.Fatalf("future sample within sync interval: got %v, want (0, 5s]", got)
	}
}

func TestDeviceMessageJSON(t *testing.T) {
	minimal, err := json.Marshal(deviceMessage{Type: "sync", Host: host.HostState{Presence: "absent"}})
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(minimal, &fields); err != nil {
		t.Fatal(err)
	}
	if len(fields) != 2 {
		t.Fatalf("minimal message fields: got %s", minimal)
	}
	for _, key := range []string{"host", "type"} {
		if _, ok := fields[key]; !ok {
			t.Fatalf("minimal message missing %q: %s", key, minimal)
		}
	}
	if string(fields["host"]) != `{"presence":"absent"}` {
		t.Fatalf("minimal host: got %s", fields["host"])
	}
	if string(fields["type"]) != `"sync"` {
		t.Fatalf("minimal type: got %s", fields["type"])
	}
	for _, key := range []string{"identity", "name", "engines", "inventory", "profile", "commands"} {
		if _, ok := fields[key]; ok {
			t.Fatalf("minimal message unexpectedly contains %q: %s", key, minimal)
		}
	}

	full, err := json.Marshal(deviceMessage{
		Host:      host.HostState{BootID: "00000000-0000-0000-0000-000000000000", Presence: "present"},
		Type:      "hello",
		Identity:  "device-identity",
		Name:      "device-name",
		Engines:   &host.EngineInventory{Backends: []string{"docker"}},
		Inventory: &host.DeviceInventory{Name: "host-name"},
		Profile:   &host.DeviceProfileSample{Revision: 2},
		Commands:  []string{"device.desktop"},
	})
	if err != nil {
		t.Fatal(err)
	}
	fields = nil
	if err := json.Unmarshal(full, &fields); err != nil {
		t.Fatal(err)
	}
	if len(fields) != 8 {
		t.Fatalf("full message fields: got %s", full)
	}
	for _, key := range []string{"host", "type", "identity", "name", "engines", "inventory", "profile", "commands"} {
		if _, ok := fields[key]; !ok {
			t.Fatalf("full message missing %q: %s", key, full)
		}
	}
	var hostFields map[string]json.RawMessage
	if err := json.Unmarshal(fields["host"], &hostFields); err != nil {
		t.Fatal(err)
	}
	if string(hostFields["bootId"]) != `"00000000-0000-0000-0000-000000000000"` || string(hostFields["presence"]) != `"present"` {
		t.Fatalf("full host: got %s", fields["host"])
	}
}

func TestDeviceStateAndProfileSettingsJSON(t *testing.T) {
	var state deviceState
	if err := json.Unmarshal([]byte(`{"type":"state","machineId":"machine-1","admission":"approved","profile":{"revision":3,"intervalSeconds":12}}`), &state); err != nil {
		t.Fatal(err)
	}
	if state.Type != "state" || state.MachineID != "machine-1" || state.Admission != "approved" ||
		state.Profile == nil || state.Profile.Revision != 3 || state.Profile.IntervalSeconds != 12 {
		t.Fatalf("unexpected state: %+v", state)
	}

	encoded, err := json.Marshal(deviceState{Type: "state", MachineID: "machine-1", Admission: "approved"})
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &fields); err != nil {
		t.Fatal(err)
	}
	if len(fields) != 3 {
		t.Fatalf("state without profile fields: got %s", encoded)
	}
	for _, key := range []string{"type", "machineId", "admission"} {
		if _, ok := fields[key]; !ok {
			t.Fatalf("state missing %q: %s", key, encoded)
		}
	}
	if _, ok := fields["profile"]; ok {
		t.Fatalf("state without profile unexpectedly contains profile: %s", encoded)
	}

	profile, err := json.Marshal(&deviceProfileSettings{Revision: 3, IntervalSeconds: 12})
	if err != nil {
		t.Fatal(err)
	}
	fields = nil
	if err := json.Unmarshal(profile, &fields); err != nil {
		t.Fatal(err)
	}
	if len(fields) != 2 {
		t.Fatalf("profile settings fields: got %s", profile)
	}
	if string(fields["revision"]) != `3` || string(fields["intervalSeconds"]) != `12` {
		t.Fatalf("profile settings: got %s", profile)
	}
}

func TestRegisterRejectsInvalidController(t *testing.T) {
	_, err := Register(context.Background(), service.Config{
		Controller: "ftp://controller", Identity: "identity", Credential: "credential",
	}, host.Dependencies{})
	if err == nil || err.Error() != "provide the Controller origin, for example http://controller:14301" {
		t.Fatalf("got %v", err)
	}
}

func TestServeConnectionRejectsInvalidController(t *testing.T) {
	err := serveConnection(context.Background(), service.Config{
		Controller: "not-a-controller", Identity: "identity", Credential: "credential",
	}, t.TempDir(), nil, &sync.Mutex{}, Options{})
	if err == nil || err.Error() != "provide the Controller origin, for example http://controller:14301" {
		t.Fatalf("got %v", err)
	}
}

func TestRunRequiresInstalledConfig(t *testing.T) {
	directory := t.TempDir()
	err := Run(context.Background(), directory, Options{})
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing config: got %v", err)
	}

	if err := os.WriteFile(filepath.Join(directory, "device.json"), []byte(`{"controller":"http://controller:14301"}`), 0600); err != nil {
		t.Fatal(err)
	}
	err = Run(context.Background(), directory, Options{})
	if err == nil || err.Error() != "installed device identity is incomplete" {
		t.Fatalf("incomplete config: got %v", err)
	}
}

func TestLoadRuntimeGuardsNilCallbacks(t *testing.T) {
	runtime, closeRuntime, err := loadRuntime(context.Background(), "directory", nil)
	if runtime != nil || closeRuntime == nil || err != nil {
		t.Fatalf("nil start: runtime=%v closePresent=%v err=%v", runtime, closeRuntime != nil, err)
	}
	closeRuntime()

	startErr := errors.New("runtime failed")
	runtime, closeRuntime, err = loadRuntime(context.Background(), "directory", func(context.Context, string) (Runtime, func(), error) {
		return nil, nil, startErr
	})
	if runtime != nil || closeRuntime == nil || !errors.Is(err, startErr) {
		t.Fatalf("nil close: runtime=%v closePresent=%v err=%v", runtime, closeRuntime != nil, err)
	}
	closeRuntime()
}
