package vm

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestParseHyperVRole(t *testing.T) {
	for _, tc := range []struct {
		state string
		name  string
		known bool
	}{
		{"Enabled\r\n", "hyperv", true},
		{"Disabled", "", true},
		{"DisabledWithPayloadRemoved", "", true},
		{"EnablePending", "", false},
		{"DisablePending", "", false},
		{"Unavailable", "", false},
		{"", "", false},
	} {
		name, err := parseHyperVRole(tc.state)
		if name != tc.name || (err == nil) != tc.known {
			t.Errorf("%q: got %q, %v", tc.state, name, err)
		}
	}
}

func TestRunRoleProbeReapsChildrenHoldingStdout(t *testing.T) {
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	out, err := runRoleProbe(ctx, path, "-test.run=^TestRoleProbeProcess$", "--", "finish", "")
	if err != nil || strings.TrimSpace(out) != "Enabled" {
		t.Fatalf("native probe did not release inherited stdout: %q, %v", out, err)
	}
}

func TestRunRoleProbeCancelsItsEntireJob(t *testing.T) {
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	marker := filepath.Join(t.TempDir(), "child")
	result := make(chan error, 1)
	go func() {
		_, err := runRoleProbe(ctx, path, "-test.run=^TestRoleProbeProcess$", "--", "wait", marker)
		result <- err
	}()

	var child windows.Handle
	for child == 0 {
		select {
		case err := <-result:
			t.Fatalf("probe quit before spawning its stdout writer: %v", err)
		case <-ctx.Done():
			t.Fatal("did not observe a running descendant")
		case <-time.After(20 * time.Millisecond):
			pidText, err := os.ReadFile(marker)
			if errors.Is(err, os.ErrNotExist) || len(pidText) == 0 {
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			pid, err := strconv.ParseUint(string(pidText), 10, 32)
			if err != nil {
				t.Fatal(err)
			}
			child, err = windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	defer windows.CloseHandle(child)
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected a cancelled probe, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a descendant kept the cancelled probe running")
	}
	wait, err := windows.WaitForSingleObject(child, 1000)
	if err != nil || wait != windows.WAIT_OBJECT_0 {
		t.Fatalf("native job did not stop its child: wait=%d err=%v", wait, err)
	}
}

// This test runs only as a subprocess started by the two lifecycle tests.
func TestRoleProbeProcess(t *testing.T) {
	if len(os.Args) != 5 || os.Args[2] != "--" {
		return
	}
	mode, marker := os.Args[3], os.Args[4]
	if mode == "child" {
		time.Sleep(30 * time.Second)
		os.Exit(0)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestRoleProbeProcess$", "--", "child", "")
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	if mode == "wait" {
		if err := os.WriteFile(marker, []byte(strconv.Itoa(cmd.Process.Pid)), 0600); err != nil {
			t.Fatal(err)
		}
		time.Sleep(30 * time.Second)
	} else {
		fmt.Println("Enabled")
	}
	os.Exit(0)
}
