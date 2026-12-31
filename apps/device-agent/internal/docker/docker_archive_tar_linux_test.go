package docker

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

func TestDockerExportSelectsExactImageRangesAndRejectsPartialReadback(t *testing.T) {
	var archive bytes.Buffer
	writer := tar.NewWriter(&archive)
	write := func(name, value string) {
		t.Helper()
		if err := writer.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(value))}); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(writer, value); err != nil {
			t.Fatal(err)
		}
	}
	writeBlob := func(value string) string {
		digest := fmt.Sprintf("%x", sha256.Sum256([]byte(value)))
		write("blobs/sha256/"+digest, value)
		return "sha256:" + digest
	}
	const config = `{"rootfs":{"type":"layers"}}`
	const payload = "immutable Docker layer"
	imageID, layerID := writeBlob(config), writeBlob(payload)
	manifest := fmt.Sprintf(`{"schemaVersion":2,"config":{"digest":%q,"size":%d},"layers":[{"digest":%q,"size":%d}]}`, imageID, len(config), layerID, len(payload))
	manifestID := writeBlob(manifest)
	write("index.json", fmt.Sprintf(`{"schemaVersion":2,"manifests":[{"digest":%q,"size":%d}]}`, manifestID, len(manifest)))
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), dockerArchiveTar)
	if err := os.WriteFile(path, archive.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	length := int64(archive.Len())
	members, root, err := dockerArchiveMembers(file, length, imageID)
	if err != nil || root != manifestID || len(members) != 3 || members[2].Digest != layerID {
		t.Fatalf("unexpected Docker export: %s, %v", root, err)
	}
	manifestMembers, manifestRoot, err := dockerArchiveMembers(file, length, manifestID)
	if err != nil || manifestRoot != manifestID || len(manifestMembers) != 3 {
		t.Fatalf("containerd manifest image ID rejected: %s, %v", manifestRoot, err)
	}
	layer := members[2]
	data, err := io.ReadAll(io.NewSectionReader(file, layer.Offset, layer.SizeBytes))
	if err != nil || string(data) != payload {
		t.Fatalf("incorrect layer range: %q, %v", data, err)
	}
	if _, _, err := dockerArchiveMembers(file, length, layerID); !errors.Is(err, nativearchive.ErrUnverifiedReplica) {
		t.Fatalf("accepted the wrong image ID: %v", err)
	}
	if err := file.Truncate(length - 512); err != nil {
		t.Fatal(err)
	}
	if _, _, err := dockerArchiveMembers(file, length-512, imageID); !errors.Is(err, nativearchive.ErrUnverifiedReplica) {
		t.Fatalf("accepted a partial archive: %v", err)
	}
}
