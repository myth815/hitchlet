package service

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestDirectionSettingsPreserveIdentityAndRetirement(t *testing.T) {
	dir := t.TempDir()
	identity := NewConfig("http://controller.test", "station")
	if err := CreateConfig(dir, identity); err != nil {
		t.Fatal(err)
	}
	listener := &Listener{Address: "127.0.0.1:9443"}
	for _, settings := range []*Listener{listener, nil} {
		if err := saveListener(dir, identity.Identity, settings); err != nil {
			t.Fatal(err)
		}
		cfg, err := ReadConfig(dir)
		if err != nil || cfg.Identity != identity.Identity || cfg.Credential != identity.Credential || (cfg.Listener == nil) != (settings == nil) {
			t.Fatalf("direction change failed: %v", err)
		}
	}
	if err := saveListener(dir, NewConfig(identity.Controller, "").Identity, listener); err != nil {
		t.Fatal(err)
	}
	if cfg, err := ReadConfig(dir); err != nil || cfg.Listener != nil {
		t.Fatal("different device's listener settings applied")
	}
	tombstone := "{\"retired\":true,\"identity\":\"" + identity.Identity + "\"}"
	file := filepath.Join(dir, "device.json")
	if err := os.WriteFile(file, []byte(tombstone), 0600); err != nil {
		t.Fatal(err)
	}
	if err := saveListener(dir, identity.Identity, listener); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != tombstone {
		t.Fatal("retirement marker lost")
	}
	if cfg, err := ReadConfig(dir); err == nil || cfg.Credential != "" {
		t.Fatal("retired credentials restored")
	}
}

func TestInstallSelectsDirectionWithoutChangingRegistration(t *testing.T) {
	dir := t.TempDir()
	registrations, installs := 0, 0
	cb := InstallCallbacks{Register: func(_ context.Context, cfg Config) (string, error) {
		registrations++
		return cfg.Identity, nil
	}}
	args := []string{"--controller", "https://controller.test"}
	run := func(extra ...string) error {
		return install(append(args, extra...), cb, dir, func() error { return nil }, func(path string) error {
			if path != dir {
				t.Fatal("wrong service state path")
			}
			installs++
			return nil
		})
	}
	if err := run("--listen", "127.0.0.1:9443"); err != nil {
		t.Fatal(err)
	}
	listening, err := ReadConfig(dir)
	if err != nil || listening.Listener == nil || listening.Listener.Address != "127.0.0.1:9443" || registrations != 0 || installs != 1 {
		t.Fatal("listener was not installed", err)
	}
	if err := run("--listen", "127.0.0.1:9444", "--tls-cert", filepath.Join(dir, "absent.pem"), "--tls-key", filepath.Join(dir, "absent.key")); err == nil {
		t.Fatal("accepted missing TLS files")
	}
	stillListening, err := ReadConfig(dir)
	if err != nil || stillListening.Listener == nil || *stillListening.Listener != *listening.Listener || installs != 1 {
		t.Fatal("invalid TLS replaced a working listener")
	}
	if err := run(); err != nil {
		t.Fatal(err)
	}
	dialing, err := ReadConfig(dir)
	if err != nil || dialing.Listener != nil || dialing.Identity != listening.Identity || dialing.Credential != listening.Credential || registrations != 1 || installs != 2 {
		t.Fatal("node-initiated registration did not reuse identity", err)
	}
}

func TestConnectionExportUsesInstalledModeAndRequiresReachableOrigin(t *testing.T) {
	dir := t.TempDir()
	identity := NewConfig("https://controller.test", "station")
	if err := CreateConfig(dir, identity); err != nil {
		t.Fatal(err)
	}
	args := []string{"--state", dir}
	var out bytes.Buffer
	if err := ExportConnection(&out, args); err != nil {
		t.Fatal(err)
	}
	var declaration map[string]string
	if err := json.Unmarshal(out.Bytes(), &declaration); err != nil {
		t.Fatal(err)
	}
	if len(declaration) != 2 || declaration["identity"] != identity.Identity || declaration["direction"] != "device" {
		t.Fatal("node-initiated export should contain only the identity and direction")
	}
	out.Reset()
	if err := ExportConnection(&out, append(args, "--origin", "https://listener.test")); err == nil || out.Len() != 0 {
		t.Fatal("origin override changed a node-initiated declaration")
	}
	if err := saveListener(dir, identity.Identity, &Listener{Address: "0.0.0.0:9443"}); err != nil {
		t.Fatal(err)
	}
	for _, origin := range []string{"", "https://user@listener.test", "https://listener.test/path"} {
		if err := ExportConnection(&out, append(args, "--origin", origin)); err == nil || out.Len() != 0 {
			t.Fatal("invalid or missing reachable origin exported a listener credential")
		}
	}
	if err := ExportConnection(&out, append(args, "--origin", "https://proxy.test/")); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(out.Bytes(), &declaration); err != nil {
		t.Fatal(err)
	}
	if declaration["identity"] != identity.Identity || declaration["origin"] != "https://proxy.test" || declaration["direction"] != "controller" || declaration["credential"] != identity.Credential {
		t.Fatal("listener declaration differs from the installed device and the provided origin")
	}
}
