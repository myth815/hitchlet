package service

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestPowerShellReusesExistingInterpreter(t *testing.T) {
	installed, err := exec.LookPath("pwsh")
	if err != nil {
		t.Skip("requires an installed PowerShell 7")
	}
	dir := t.TempDir()
	t.Setenv("ProgramFiles", dir)
	t.Setenv("HITCHLET_PWSH_PATH", installed)
	if found := findPowerShell(dir); found != installed {
		t.Fatal("configured interpreter not reused", found)
	}
	if err := savePowerShell(dir, installed); err != nil {
		t.Fatal(err)
	}
	// The SCM process has a different environment from the SSH login.
	t.Setenv("HITCHLET_PWSH_PATH", "")
	if found, err := selectedPowerShell(dir); err != nil || found != installed {
		t.Fatal("service lost its selected interpreter", err)
	}
}

func TestPowerShellSkipsBrokenCandidates(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ProgramFiles", dir)
	custom := filepath.Join(dir, "custom-pwsh.exe")
	t.Setenv("HITCHLET_PWSH_PATH", custom)
	standard := filepath.Join(dir, "PowerShell", "7", "pwsh.exe")
	for _, path := range []string{custom, standard, managedPowerShell(dir)} {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("broken"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if found := findPowerShell(dir); found != "" {
		t.Fatal("accepted a broken executable", found)
	}
	if runtime.GOOS != "windows" {
		if err := os.WriteFile(custom, []byte("#!/bin/sh\necho 5\n"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(standard, []byte("#!/bin/sh\necho 7\n"), 0700); err != nil {
			t.Fatal(err)
		}
		if found := findPowerShell(dir); found != standard {
			t.Fatal("did not prefer working PowerShell 7 over version 5", found)
		}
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

func TestPowerShellRepairAfterFailedDownload(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HITCHLET_PWSH_PATH", "")
	t.Setenv("ProgramFiles", dir)
	managed := managedPowerShell(dir)
	if err := os.MkdirAll(filepath.Dir(managed), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(managed, []byte("old"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := installPowerShell(t.Context(), dir, strings.NewReader("partial"), "wrong"); err == nil {
		t.Fatal("accepted a partial archive")
	}
	if data, err := os.ReadFile(managed); err != nil || string(data) != "old" {
		t.Fatal("failed download changed the previous cache", err)
	}
	var archive bytes.Buffer
	digest := ""
	if runtime.GOOS == "windows" {
		source := os.Getenv("HITCHLET_TEST_PWSH_ARCHIVE")
		if source == "" {
			t.Skip("requires the Windows PowerShell release archive")
		}
		data, err := os.ReadFile(source)
		if err != nil {
			t.Fatal(err)
		}
		archive.Write(data)
		digest = powerShellSHA256[runtime.GOARCH]
	} else {
		zipper := zip.NewWriter(&archive)
		entry, err := zipper.Create("pwsh.exe")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte("#!/bin/sh\ncase \"$*\" in *Major*) echo 7;; *) echo 7.6.11;; esac\n")); err != nil {
			t.Fatal(err)
		}
		if err := zipper.Close(); err != nil {
			t.Fatal(err)
		}
		digest = fmt.Sprintf("%x", sha256.Sum256(archive.Bytes()))
	}
	if err := installPowerShell(t.Context(), dir, &archive, digest); err != nil {
		t.Fatal(err)
	}
	if found := findPowerShell(dir); found != managed {
		t.Fatal("replacement interpreter not usable", found)
	}
	if files, err := os.ReadDir(filepath.Dir(filepath.Dir(managed))); err != nil || len(files) != 1 {
		t.Fatal("unexpected staging files", err)
	}
}
