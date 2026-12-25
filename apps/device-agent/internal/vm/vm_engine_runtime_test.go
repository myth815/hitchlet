package vm

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestManagedVMRuntimeReusesRetiredNamespace(t *testing.T) {
	if platformVMEngine == "" {
		t.Skip("no native VM engine")
	}
	dir := t.TempDir()
	request := vmEngineSetup{
		Provider:          platformVMEngine,
		InstallationID:    "10000000-0000-4000-8000-000000000001",
		RuntimeIdentityID: "20000000-0000-4000-8000-000000000002",
	}
	original := vmEngineRuntimeIdentity{
		InstallationID:    request.InstallationID,
		RuntimeIdentityID: "30000000-0000-4000-8000-000000000003",
		NamespaceID:       "40000000-0000-4000-8000-000000000004",
	}
	write := func(name string, data []byte) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, data, 0700); err != nil {
			t.Fatal(err)
		}
	}
	bundle := localVMRuntimeBundle(dir, request.Provider, nil)
	node, entrypoint := vmRuntimeBundleFiles(request.Provider)
	for _, name := range []string{node, entrypoint, "package.json"} {
		write(filepath.Join(bundle, name), []byte("fixture"))
	}
	root := filepath.Dir(managedVMRuntimeConfig(dir, request.Provider))
	marker := filepath.Join(root, "namespace.json")
	if platformVMEngine == "hyperv" {
		marker = filepath.Join(root, "state", "namespace.json")
	} else {
		write(filepath.Join(dir, "engines", "tart"), []byte("#!/bin/sh\nexit 0\n"))
	}
	data, err := json.Marshal(original)
	if err != nil {
		t.Fatal(err)
	}
	write(marker, data)
	template := filepath.Join(root, "templates", "base")
	write(template, []byte("keep"))
	foreign := request
	foreign.InstallationID = "50000000-0000-4000-8000-000000000005"
	if _, _, err := prepareEngineRuntime(context.Background(), dir, foreign); err == nil {
		t.Fatal("accepted a namespace from another installation")
	}
	if _, err := os.Stat(managedVMRuntimeConfig(dir, request.Provider)); !os.IsNotExist(err) {
		t.Fatal("overwrote configuration before validating ownership")
	}
	for attempt := range 2 {
		got, changed, err := prepareEngineRuntime(context.Background(), dir, request)
		if err != nil || got == nil || !got.ManagedByDevice || got.RuntimeIdentityID != original.RuntimeIdentityID ||
			got.NamespaceID != original.NamespaceID || changed != (attempt == 0) {
			t.Fatalf("unexpected setup on attempt %d: %+v %v %v", attempt, got, changed, err)
		}
	}
	for name, expected := range map[string]string{marker: string(data), template: "keep"} {
		if content, err := os.ReadFile(name); err != nil || string(content) != expected {
			t.Fatalf("changed retained state %s: %v", name, err)
		}
	}
}
