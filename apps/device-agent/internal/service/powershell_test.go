package service

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPowerShellReusesExistingInterpreter(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ProgramFiles", dir)
	t.Setenv("HITCHLET_PWSH_PATH", "")
	standard := filepath.Join(dir, "PowerShell", "7", "pwsh.exe")
	if err := os.MkdirAll(filepath.Dir(standard), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(standard, []byte("existing"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := installPowerShell(t.Context(), dir, nil, ""); err != nil || powerShellPath(dir) != standard {
		t.Fatal("standard installation not reused", err)
	}
	custom := filepath.Join(dir, "custom-pwsh.exe")
	if err := os.WriteFile(custom, []byte("custom"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HITCHLET_PWSH_PATH", custom)
	if powerShellPath(dir) != custom {
		t.Fatal("configured interpreter not reused")
	}
}

func TestPowerShellRejectsFailedPreparationWithoutPublishing(t *testing.T) {
	t.Setenv("HITCHLET_PWSH_PATH", "")
	t.Setenv("ProgramFiles", t.TempDir())
	var archive bytes.Buffer
	zipper := zip.NewWriter(&archive)
	if _, err := zipper.Create("pwsh.exe"); err != nil {
		t.Fatal(err)
	}
	if err := zipper.Close(); err != nil {
		t.Fatal(err)
	}
	for _, digest := range []string{"wrong", fmt.Sprintf("%x", sha256.Sum256(archive.Bytes()))} {
		dir := t.TempDir()
		if err := installPowerShell(context.Background(), dir, bytes.NewReader(archive.Bytes()), digest); err == nil {
			t.Fatal("accepted an invalid archive or executable")
		}
		if files, err := os.ReadDir(filepath.Join(dir, "tools")); err != nil || len(files) != 0 {
			t.Fatal("failed installation left files", err)
		}
	}
}

func TestSSHArgumentsRejectAlteredInstaller(t *testing.T) {
	if _, err := sshArguments(strings.NewReader("{\"args\":[],\"digest\":\"wrong\"}")); err == nil {
		t.Fatal("accepted mismatched installer")
	}
}
