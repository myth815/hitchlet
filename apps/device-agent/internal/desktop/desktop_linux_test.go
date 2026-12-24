package desktop

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVNCPasswordFileMatchesTigerVNC(t *testing.T) {
	encoded := vncPasswordFile("repass12")
	if got := hex.EncodeToString(encoded[:]); got != "533f0451015ea862" {
		t.Fatalf("TigerVNC password format mismatch: %s", got)
	}
}

func TestDesktopDisableRequiresAnExactPackAndNoPassword(t *testing.T) {
	account := desktopAccount{
		Username: "hitchlet", Platform: "linux", Principal: "1000",
		Marker: "00000000-0000-4000-8000-000000000001",
	}
	for _, test := range []struct {
		pack, password string
		ok             bool
	}{
		{"xfce", "", true},
		{"", "", false},
		{"rdp", "", false},
		{"xfce", "12345678", false},
	} {
		request, err := json.Marshal(desktopRequest{
			Action: "disable", Account: account, Desktop: test.pack, Password: test.password,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := decodeDesktopRequest(request); (err == nil) != test.ok {
			t.Errorf("disable request for pack %q accepted = %v, want %v", test.pack, err == nil, test.ok)
		}
	}
	if !ownsDesktopAccount("hitchlet:x:1000:1000:Hitchlet-managed-"+account.Marker+":/home/hitchlet:/bin/sh", account) {
		t.Fatal("owned service account was rejected")
	}
	if ownsDesktopAccount("hitchlet:x:2000:1000:Hitchlet-managed-"+account.Marker+":/home/hitchlet:/bin/sh", account) {
		t.Fatal("recreated service account was accepted")
	}
}

func TestLinuxDesktopScriptAndGoShareRootAndUnit(t *testing.T) {
	if linuxDesktopRoot != "/var/lib/hitchlet/remote-desktop" {
		t.Fatalf("unexpected Linux desktop root: %q", linuxDesktopRoot)
	}
	if strings.Contains(linuxDesktopSetup, "/var/lib/hitchlet-device/remote-desktop") {
		t.Fatal("desktop script still uses the old state-directory root")
	}
	if strings.Contains(linuxDesktopSetup, linuxDesktopRoot) {
		t.Fatal("desktop script duplicates the authoritative root instead of consuming it")
	}
	if !strings.Contains(linuxDesktopSetup, "root=$5") ||
		!strings.Contains(linuxDesktopSetup, "unit=$6") {
		t.Fatal("desktop script does not consume the shared root and unit contract")
	}
	if !strings.Contains(linuxDesktopSetup, `rm -f "$dir/passwd" "$dir/passwd.new"`) {
		t.Fatal("desktop script does not remove passwd and temporary passwd files")
	}
	account := desktopAccount{
		Username: "hitchlet", Platform: "linux", Principal: "1000",
		Marker: "00000000-0000-4000-8000-000000000001",
	}
	args := linuxDesktopSetupArgs(account, linuxDesktopDisk("basic"))
	if len(args) != 9 || args[2] != "hitchlet-vnc" || args[7] != linuxDesktopRoot || args[8] != linuxDesktopUnit(account.Marker) {
		t.Fatalf("desktop setup arguments do not pass the shared unit and root: %#v", args)
	}
	if linuxDesktopUnit(account.Marker) != "hitchlet-vnc-"+account.Marker {
		t.Fatalf("unexpected unit name: %q", linuxDesktopUnit(account.Marker))
	}
}

func TestRemoveLinuxDesktopStateKeepsOtherMarkersAndSharedState(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "remote-desktop")
	tools := filepath.Join(base, "tools", "remote-vnc", "basic", "disk.ext4")
	marker := "00000000-0000-4000-8000-000000000001"
	other := "00000000-0000-4000-8000-000000000002"
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(root, "setup.lock"), "shared")
	write(filepath.Join(root, marker, "passwd"), "12345678")
	write(filepath.Join(root, marker, "passwd.new"), "87654321")
	write(filepath.Join(root, other, "passwd"), "abcdefgh")
	write(tools, "tool-image")
	if err := removeLinuxDesktop(context.Background(), root, marker); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{
		filepath.Join(root, marker),
		filepath.Join(root, marker, "passwd"),
		filepath.Join(root, marker, "passwd.new"),
	} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("removed marker path remains %s: %v", path, err)
		}
	}
	for _, path := range []string{
		filepath.Join(root, "setup.lock"),
		filepath.Join(root, other, "passwd"),
		tools,
	} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("unrelated path was changed %s: %v", path, err)
		}
	}
	if err := removeLinuxDesktopState(root, "../"+other); err == nil {
		t.Fatal("accepted an invalid marker path")
	}
	if _, err := os.Stat(filepath.Join(root, other, "passwd")); err != nil {
		t.Fatalf("invalid marker cleanup touched another marker: %v", err)
	}
}

func TestLinuxDesktopRetireMarkerMatchesCurrentDeviceOnly(t *testing.T) {
	const current = "00000000-0000-4000-8000-000000000001"
	const other = "00000000-0000-4000-8000-000000000002"
	account := desktopAccount{
		Username: "hitchlet", Platform: "linux", Principal: "1000", Marker: current,
	}
	otherAccount := desktopAccount{
		Username: "hitchlet-2", Platform: "linux", Principal: "1001", Marker: other,
	}
	users := map[string]desktopAccount{"hitchlet": account, "hitchlet-2": otherAccount}
	marker, err := linuxDesktopRetireMarker(current, desktopAccountState{Account: account}, true, users)
	if err != nil || marker != current {
		t.Fatalf("current desktop marker = %q, %v", marker, err)
	}
	if marker, err := linuxDesktopRetireMarker(current, desktopAccountState{Account: otherAccount}, true, users); err == nil || marker != "" {
		t.Fatalf("mismatched state accepted marker=%q err=%v", marker, err)
	}
	if marker, err := linuxDesktopRetireMarker(current, desktopAccountState{}, false, map[string]desktopAccount{"hitchlet-2": otherAccount}); err != nil || marker != "" {
		t.Fatalf("unrelated local marker selected marker=%q err=%v", marker, err)
	}
	if marker, err := linuxDesktopRetireMarker(current, desktopAccountState{}, false, users); err != nil || marker != current {
		t.Fatalf("matching local marker not selected marker=%q err=%v", marker, err)
	}
	changed := account
	changed.Principal = "1009"
	changedUsers := map[string]desktopAccount{"hitchlet": changed}
	if marker, err := linuxDesktopRetireMarker(current, desktopAccountState{Account: account}, true, changedUsers); err == nil || marker != "" {
		t.Fatalf("changed local account accepted marker=%q err=%v", marker, err)
	}
}

func TestRetireLinuxDesktopCleansOnlyCurrentMarker(t *testing.T) {
	base := t.TempDir()
	stateDir := filepath.Join(base, "state")
	root := filepath.Join(base, "remote-desktop")
	tools := filepath.Join(base, "tools", "remote-vnc", "basic", "disk.ext4")
	marker := "00000000-0000-4000-8000-000000000001"
	other := "00000000-0000-4000-8000-000000000002"
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	account := desktopAccount{
		Username: "hitchlet-999999", Platform: "linux", Principal: "1000", Marker: marker,
	}
	if err := saveDesktopAccount(stateDir, desktopAccountState{Account: account}); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(stateDir, "device.json"), "device")
	write(filepath.Join(root, "setup.lock"), "shared")
	write(filepath.Join(root, marker, "passwd"), "12345678")
	write(filepath.Join(root, marker, "passwd.new"), "87654321")
	write(filepath.Join(root, other, "passwd"), "abcdefgh")
	write(tools, "tool-image")
	if err := retireLinuxDesktop(context.Background(), stateDir, marker, root); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{
		filepath.Join(root, marker),
		filepath.Join(root, marker, "passwd"),
		filepath.Join(root, marker, "passwd.new"),
	} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("retired marker path remains %s: %v", path, err)
		}
	}
	for _, path := range []string{
		filepath.Join(root, "setup.lock"),
		filepath.Join(root, other, "passwd"),
		filepath.Join(stateDir, "desktop-account.json"),
		filepath.Join(stateDir, "device.json"),
		tools,
	} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("unrelated path missing after retirement %s: %v", path, err)
		}
	}
	otherStateDir := filepath.Join(base, "state-other")
	otherAccount := account
	otherAccount.Marker = other
	if err := saveDesktopAccount(otherStateDir, desktopAccountState{Account: otherAccount}); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(root, marker, "passwd"), "12345678")
	if err := retireLinuxDesktop(context.Background(), otherStateDir, marker, root); err == nil {
		t.Fatal("retired a marker that did not match the recorded device identity")
	}
	if _, err := os.Stat(filepath.Join(root, marker, "passwd")); err != nil {
		t.Fatalf("mismatched retirement removed marker state: %v", err)
	}
}
