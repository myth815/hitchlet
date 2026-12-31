package docker

import (
	"archive/tar"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestNativeArchiveStageExtractsOverlayEvidence(t *testing.T) {
	if !canReadOverlayMetadata() || os.Geteuid() != 0 {
		t.Skip("requires Linux root with trusted OverlayFS metadata capability")
	}
	root := t.TempDir()
	upperPath := filepath.Join(root, "upper")
	if err := os.Mkdir(upperPath, 0700); err != nil {
		t.Fatal(err)
	}
	data := stageTarFixture(t, &tar.Header{Name: ".", Typeflag: tar.TypeDir, Mode: 0750},
		&tar.Header{Name: "./opaque", Typeflag: tar.TypeDir, Mode: 0750, PAXRecords: map[string]string{"SCHILY.xattr.trusted.overlay.opaque": "y"}},
		&tar.Header{Name: "./file", Typeflag: tar.TypeReg, Mode: 0640, Size: 3}, &tar.Header{Name: "./hardlink", Typeflag: tar.TypeLink, Linkname: "./file"},
		&tar.Header{Name: "./whiteout", Typeflag: tar.TypeChar, Devmajor: 0, Devminor: 0, Mode: 0600})
	if err := validateStageTar(t.Context(), bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	file, err := os.CreateTemp(root, "archive-")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err = file.Write(data); err != nil {
		t.Fatal(err)
	}
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	upper, err := os.Open(upperPath)
	if err != nil {
		t.Fatal(err)
	}
	defer upper.Close()
	if err := extractStageTar(t.Context(), file, upper); err != nil {
		t.Fatal(err)
	}
	var fi, hi, wh, ui unix.Stat_t
	for _, v := range []struct {
		name string
		stat *unix.Stat_t
	}{{"file", &fi}, {"hardlink", &hi}, {"whiteout", &wh}, {".", &ui}} {
		if err := unix.Lstat(filepath.Join(upperPath, v.name), v.stat); err != nil {
			t.Fatal(err)
		}
	}
	if fi.Ino != hi.Ino || fi.Mode&0777 != 0640 || wh.Mode&unix.S_IFMT != unix.S_IFCHR || wh.Rdev != 0 {
		t.Fatal("metadata lost")
	}
	value := make([]byte, 16)
	n, err := unix.Getxattr(filepath.Join(upperPath, "opaque"), "trusted.overlay.opaque", value)
	if err != nil || string(value[:n]) != "y" {
		t.Fatal("opaque lost", err)
	}
	if err := checkPortableOverlay(t.Context(), upper, uint64(ui.Dev)); err != nil {
		t.Fatal(err)
	}
	if n, err := syncStageTree(t.Context(), upper, uint64(ui.Dev)); err != nil || n != 3 {
		t.Fatalf("logical bytes=%d err=%v", n, err)
	}
}
