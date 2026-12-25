package vm

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func retiringRuntime(t *testing.T) string {
	t.Helper()
	if platformVMEngine == "" {
		t.Skip("no native VM engine")
	}
	dir := t.TempDir()
	loader := filepath.Join(dir, "vm-runtime.json")
	config := managedVMRuntimeConfig(dir, platformVMEngine)
	root := filepath.Dir(config)
	marker := filepath.Join(root, "namespace.json")
	if platformVMEngine == "hyperv" {
		marker = filepath.Join(root, "state", "namespace.json")
	}
	identity := vmEngineRuntimeIdentity{
		InstallationID:    "10000000-0000-4000-8000-000000000001",
		RuntimeIdentityID: "20000000-0000-4000-8000-000000000002",
		NamespaceID:       "30000000-0000-4000-8000-000000000003",
	}
	write := func(path string, value any) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(loader, vmRuntimeConfig{Config: config, ManagedByDevice: true})
	write(config, vmEngineRuntimeConfig{
		vmEngineRuntimeIdentity: identity,
		NamespaceFile:           marker,
		StateDirectory:          filepath.Dir(marker),
	})
	write(marker, identity)
	manual := filepath.Join(root, "templates", "base")
	write(manual, "keep")
	return dir
}

func TestHostRetirementRetriesFailedTartInventory(t *testing.T) {
	if platformVMEngine != "tart" {
		t.Skip("Tart fixture")
	}
	dir := retiringRuntime(t)
	config := managedVMRuntimeConfig(dir, platformVMEngine)
	root := filepath.Dir(config)
	binary := filepath.Join(dir, "engines", "tart")
	inventory := filepath.Join(root, "inventory")
	script := []byte("#!/bin/sh\ncat \"$TART_HOME/inventory\"\n")
	if err := os.WriteFile(binary, script, 0700); err != nil {
		t.Fatal(err)
	}
	if err := recordVMEngineInstall(dir, "40000000-0000-4000-8000-000000000004", fmt.Sprintf("%x", sha256.Sum256(script))); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	var settings map[string]any
	if err := json.Unmarshal(data, &settings); err != nil {
		t.Fatal(err)
	}
	settings["executable"], settings["tartHome"] = binary, root
	data, err = json.Marshal(settings)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(inventory, []byte("null"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := RetireHostEngine(context.Background(), dir); err == nil {
		t.Fatal("incomplete inventory must prevent removal")
	}
	for _, path := range []string{binary, config, vmEngineInstallMarker(dir), filepath.Join(dir, "vm-runtime.json")} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("lost cleanup input: %s", path)
		}
	}
	if err := os.WriteFile(inventory, []byte("[]"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := RetireHostEngine(context.Background(), dir); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{binary, config, vmEngineInstallMarker(dir), filepath.Join(dir, "vm-runtime.json")} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("managed path remains: %s", path)
		}
	}
}

func TestHostRetirementRecoversInterruptedFileCleanup(t *testing.T) {
	dir := retiringRuntime(t)
	loader := filepath.Join(dir, "vm-runtime.json")
	config := managedVMRuntimeConfig(dir, platformVMEngine)
	root := filepath.Dir(config)
	marker := filepath.Join(root, "namespace.json")
	if platformVMEngine == "hyperv" {
		marker = filepath.Join(root, "state", "namespace.json")
	}
	manual := filepath.Join(root, "templates", "base")
	// A managed runtime attached to an external engine must not remove the engine.
	// A file where the release parent should be forces cleanup to fail after loader removal.
	blocker := filepath.Dir(vmEngineReleaseDirectory(dir))
	if err := os.WriteFile(blocker, []byte("obstruction"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := RetireHostEngine(context.Background(), dir); err == nil {
		t.Fatal("expected interrupted cleanup")
	}
	receiptPath := filepath.Join(dir, platformVMEngine+"-retirement.json")
	data, err := os.ReadFile(receiptPath)
	var receipt vmEngineRetirement
	if err != nil || json.Unmarshal(data, &receipt) != nil || receipt.Type != "retained" || receipt.Finalized {
		t.Fatal("missing durable cleanup decision")
	}
	if err := os.Remove(blocker); err != nil {
		t.Fatal(err)
	}
	if err := RetireHostEngine(context.Background(), dir); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(receiptPath)
	if err != nil || json.Unmarshal(data, &receipt) != nil || !receipt.Finalized {
		t.Fatal("cleanup not finalized")
	}
	for _, path := range []string{loader, config} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("managed path remains: %s", path)
		}
	}
	for _, path := range []string{marker, manual} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("retained path removed: %s", path)
		}
	}
}
