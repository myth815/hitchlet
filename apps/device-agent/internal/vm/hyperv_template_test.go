package vm

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestCapturePreflight(t *testing.T) {
	dir := t.TempDir()
	archive := filepath.Join(dir, "image.TAR.GZ")
	if _, err := templateArchivePath(archive, true); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(archive, []byte("existing archive"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := templateArchivePath(archive, true); !errors.Is(err, os.ErrExist) {
		t.Fatalf("capture into existing archive returned %v", err)
	}
	if _, err := templateArchivePath(archive, false); err != nil {
		t.Fatal(err)
	}
	if _, err := templateArchivePath(filepath.Join(dir, "image.zip"), true); err == nil {
		t.Fatal("unsupported archive format passed capture preflight")
	}
	for _, name := range []string{"windows.", ".", "../windows"} {
		if validTemplateName(name) {
			t.Fatalf("invalid portable template name %q", name)
		}
	}
	if !validTemplateName("windows-dev.2") {
		t.Fatal("versioned template name rejected")
	}
}

func TestPortableHyperVTemplate(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "source")
	files := map[string]string{"Virtual Machines/base.vmcx": "configuration", "Virtual Hard Disks/base.vhdx": "disk image bytes"}
	for name, data := range files {
		file := filepath.Join(source, name)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	d := hyperVDescriptor{Name: "sample", ExportRoot: source, GuestOS: "linux", Generation: 2, ConfigRelativePath: "Virtual Machines/base.vmcx",
		ExpectedDigest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
	for _, ext := range []string{".tar", ".tar.gz", ".TAR.GZ"} {
		t.Run(ext, func(t *testing.T) {
			descriptor := d
			if ext == ".tar" {
				descriptor.GuestOS = "windows"
			}
			dir := t.TempDir()
			archive := filepath.Join(dir, "sample"+ext)
			if err := packHyperVTemplate(archive, descriptor); err != nil {
				t.Fatal(err)
			}
			local := filepath.Join(dir, "local"+ext)
			seal := func(action, file string) (string, error) {
				raw, err := os.ReadFile(file)
				if err != nil {
					return "", err
				}
				var restored hyperVDescriptor
				if err := json.Unmarshal(raw, &restored); err != nil {
					return "", err
				}
				if action != "--seal-template" || restored.ExportRoot != filepath.Join(local, d.Name, "export") ||
					restored.ExpectedDigest != d.ExpectedDigest || restored.ConfigRelativePath != d.ConfigRelativePath {
					return "", errors.New("incorrect binding")
				}
				for name, data := range files {
					if descriptor.GuestOS == "windows" && filepath.Ext(name) == ".vhdx" {
						info, err := os.Stat(filepath.Join(restored.ExportRoot, name))
						if err != nil || info.Mode().Perm()&0200 != 0 {
							return "", errors.New("imported template disk is writable")
						}
					}
					raw, err := os.ReadFile(filepath.Join(restored.ExportRoot, name))
					if err != nil || string(raw) != data {
						return "", errors.New("incorrect template file")
					}
				}
				return restored.ExpectedDigest, nil
			}
			if _, err := importHyperVTemplate(archive, local, func(string, string) (string, error) { return "", errors.New("digest mismatch") }); err == nil {
				t.Fatal("expected rejection")
			}
			if _, err := os.Stat(filepath.Join(local, d.Name)); !os.IsNotExist(err) {
				t.Fatal("partial import retained")
			}
			if _, err := importHyperVTemplate(archive, local, seal); err != nil {
				t.Fatal(err)
			}
			if _, err := importHyperVTemplate(archive, local, seal); !os.IsExist(err) {
				t.Fatal("unexpected overwrite")
			}
			info, err := os.Stat(archive)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Truncate(archive, info.Size()/2); err != nil {
				t.Fatal(err)
			}
			if _, err := importHyperVTemplate(archive, filepath.Join(dir, "broken"+ext), seal); err == nil {
				t.Fatal("truncated archive accepted")
			}
		})
	}
}
