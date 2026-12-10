package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func vmFixtureArchive(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var output bytes.Buffer
	compressed := gzip.NewWriter(&output)
	tarball := tar.NewWriter(compressed)
	for name, value := range files {
		if err := tarball.WriteHeader(&tar.Header{
			Name: name, Mode: 0700, Size: int64(len(value)), Typeflag: tar.TypeReg,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(tarball, value); err != nil {
			t.Fatal(err)
		}
	}
	if err := tarball.Close(); err != nil {
		t.Fatal(err)
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
	return output.Bytes()
}

func TestStagesOnlyTheVerifiedRuntimeBundle(t *testing.T) {
	dir := t.TempDir()
	manual := filepath.Join(dir, "engine-assets", "vm-runtime")
	if err := os.MkdirAll(manual, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(manual, "operator-file"), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	bundle := vmFixtureArchive(t, map[string]string{
		"node.exe":            "native fixture",
		"package.json":        "{}",
		"dist/hyperv-main.js": "entrypoint",
	})
	checksum := sha256.Sum256(bundle)
	digest := hex.EncodeToString(checksum[:])
	request := vmEngineSetup{Provider: "hyperv", Assets: &vmEngineAssets{
		Runtime: vmEngineAsset{Bytes: int64(len(bundle)), Digest: digest},
	}}
	calls := 0
	download := func(_ context.Context, path string) (io.ReadCloser, error) {
		calls++
		if path != "/join/vm-engine-assets/hyperv/"+request.Assets.Runtime.Digest+"/runtime" {
			t.Fatalf("unexpected release route %q", path)
		}
		return io.NopCloser(bytes.NewReader(bundle)), nil
	}
	request.Assets.Runtime.Digest = "0000000000000000000000000000000000000000000000000000000000000000"
	if err := stageVMEngineAssets(context.Background(), download, dir, request); err == nil {
		t.Fatal("accepted a damaged release")
	}
	request.Assets.Runtime.Digest = digest
	for i := 0; i < 2; i++ {
		if err := stageVMEngineAssets(context.Background(), download, dir, request); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 2 {
		t.Fatalf("expected one failed and one verified fetch, got %d", calls)
	}
	if _, err := os.Stat(filepath.Join(manual, "operator-file")); err != nil {
		t.Fatalf("operator-supplied staging was modified: %v", err)
	}
	entrypoint := filepath.Join(vmEngineReleaseDirectory(dir), "runtime-"+digest, "dist", "hyperv-main.js")
	if err := os.Remove(entrypoint); err != nil {
		t.Fatal(err)
	}
	if err := stageVMEngineAssets(context.Background(), download, dir, request); err != nil || calls != 3 {
		t.Fatalf("could not repair its own cached bundle: %v", err)
	}
	entry, err := os.ReadFile(entrypoint)
	if err != nil || string(entry) != "entrypoint" {
		t.Fatalf("bad installed entrypoint: %v", err)
	}
}

func TestRejectsRuntimeArchiveTraversal(t *testing.T) {
	dir := t.TempDir()
	archive := filepath.Join(dir, "archive")
	if err := os.WriteFile(archive, vmFixtureArchive(t, map[string]string{"../outside": "unexpected"}), 0600); err != nil {
		t.Fatal(err)
	}
	if err := unpackVMRuntime(archive, filepath.Join(dir, "contents"), "tart"); err == nil {
		t.Fatal("accepted a package path outside its directory")
	}
	if _, err := os.Stat(filepath.Join(dir, "outside")); !os.IsNotExist(err) {
		t.Fatal("archive escaped staging")
	}
}

func TestRetiringManagedRuntimeKeepsAttachedEngineAndManualAssets(t *testing.T) {
	directory := t.TempDir()
	config := managedVMRuntimeConfig(directory, "tart")
	loader := filepath.Join(directory, "vm-runtime.json")
	manual := filepath.Join(directory, "engine-assets", "vm-runtime", "operator-file")
	release := filepath.Join(vmEngineReleaseDirectory(directory), "runtime-fixture")
	marker := vmEngineInstallMarker(directory)
	for _, name := range []string{config, manual, release, marker} {
		if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	data, err := json.Marshal(vmRuntimeConfig{Config: config, ManagedByDevice: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(loader, data, 0600); err != nil {
		t.Fatal(err)
	}
	if changed, err := completeLocalVMRemoval(directory, "tart", "retained", true); err != nil || !changed {
		t.Fatalf("retained engine did not retire its managed Runtime: %v", err)
	}
	for _, name := range []string{loader, config, release} {
		if _, err := os.Stat(name); !os.IsNotExist(err) {
			t.Fatalf("managed path remains: %s: %v", name, err)
		}
	}
	for _, name := range []string{manual, marker} {
		if _, err := os.Stat(name); err != nil {
			t.Fatalf("retained path was changed: %s: %v", name, err)
		}
	}
	if changed, err := completeLocalVMRemoval(directory, "tart", "retained", true); err != nil || changed {
		t.Fatalf("managed Runtime removal could not be replayed: %v", err)
	}
}
