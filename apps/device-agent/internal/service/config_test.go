package service

import (
	"os"
	"path/filepath"
	"slices"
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

func TestReinstallPreservesManagementIdentity(t *testing.T) {
	dir := t.TempDir()
	installs := 0
	cb := InstallCallbacks{}
	args := []string{"--controller", "https://controller.test"}
	run := func(extra ...string) error {
		return install(append(args, extra...), cb, dir, func() error { return nil }, func(path string) error {
			if path != dir {
				t.Fatal("wrong service state path")
			}
			installs++
			cfg, err := ReadConfig(path)
			if err != nil {
				return err
			}
			if cfg.Listener == nil {
				return RecordRegistration(path, cfg.Identity, "machine-id")
			}
			return nil
		})
	}
	if err := run("--managed"); err != nil {
		t.Fatal(err)
	}
	initial, err := ReadConfig(dir)
	if err != nil || !initial.Managed || initial.Credential != "" || initial.Listener != nil {
		t.Fatal("unexpected service identity", err)
	}
	if err := run("--managed"); err != nil {
		t.Fatal(err)
	}
	retry, err := ReadConfig(dir)
	if err != nil || retry.Identity != initial.Identity || installs != 2 {
		t.Fatal("reinstall did not reuse identity", err)
	}
	if err := run("--listen", "127.0.0.1:9443"); err == nil {
		t.Fatal("accepted a listener without an installation")
	}
}

// Local SSH acceptance exercises the real installer in a temporary state
// directory. Only the host service manager is replaced by a test callback.
func TestIsolatedInstall(t *testing.T) {
	dir := os.Getenv("HITCHLET_TEST_STATE")
	if dir == "" {
		t.Skip("requires the local device direction test")
	}
	start := slices.Index(os.Args, "--")
	if start < 0 {
		t.Fatal("missing installation arguments")
	}
	err := install(os.Args[start+1:], InstallCallbacks{}, dir, func() error { return nil }, func(string) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
}
