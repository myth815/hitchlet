package desktop

import (
	"bytes"
	"context"
	"crypto/des"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"math/bits"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const Platform = "linux"
const linuxDesktopAddress = "127.0.0.1:5900"
const linuxDesktopTools = "/var/lib/hitchlet/tools/remote-vnc"
const linuxDesktopRoot = "/var/lib/hitchlet/remote-desktop"

//go:embed desktop/tigervnc.sh
var linuxDesktopSetup string

func linuxDesktopUnit(marker string) string {
	return "hitchlet-vnc-" + marker
}

func linuxDesktopSetupArgs(account desktopAccount, disk string) []string {
	return []string{"-c", linuxDesktopSetup, "hitchlet-vnc", account.Username, account.Principal, account.Marker, disk, linuxDesktopRoot, linuxDesktopUnit(account.Marker)}
}

func linuxDesktopDisk(desktop string) string {
	if desktop == "basic" {
		return filepath.Join(linuxDesktopTools, "disk.ext4")
	}
	return filepath.Join(linuxDesktopTools, desktop, "disk.ext4")
}

func inspectDesktop(ctx context.Context, account desktopAccount) desktopReceipt {
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return desktopReceipt{State: "unsupported", Reason: "linux_system"}
	}
	if _, err := exec.LookPath("systemctl"); err != nil {
		return desktopReceipt{State: "unsupported", Reason: "linux_system"}
	}
	var available []string
	for _, desktop := range desktopPacks {
		if info, err := os.Stat(linuxDesktopDisk(desktop)); err == nil && info.Mode().IsRegular() {
			available = append(available, desktop)
		}
	}
	if len(available) == 0 {
		return desktopReceipt{State: "unavailable", Reason: "desktop_tool_unavailable"}
	}
	check, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	unit := linuxDesktopUnit(account.Marker)
	if exec.CommandContext(check, "systemctl", "is-active", "--quiet", unit).Run() == nil {
		images, err := exec.CommandContext(check, "systemctl", "show", "--property=MountImages", "--value", unit).Output()
		var selected string
		if err == nil {
			for _, desktop := range available {
				if strings.Contains(string(images), linuxDesktopDisk(desktop)+":") {
					selected = desktop
					break
				}
			}
		}
		listeners, err := exec.CommandContext(check, "ss", "-Hln4t", "sport = :5900").Output()
		_, ready := os.Stat(filepath.Join("/run", unit, "ready"))
		if selected != "" && err == nil && ready == nil && strings.Contains(string(listeners), linuxDesktopAddress+" ") {
			return desktopReceipt{State: "ready", Port: 5900, Desktop: selected, Desktops: available}
		}
	}
	return desktopReceipt{State: "available", Desktops: available}
}

func enableDesktop(ctx context.Context, request desktopRequest) desktopReceipt {
	status := inspectDesktop(ctx, request.Account)
	if status.State == "unsupported" || len(status.Desktops) == 0 {
		return status
	}
	desktop := request.Desktop
	if desktop == "" {
		desktop = status.Desktop
	}
	if desktop == "" {
		desktop = status.Desktops[0]
	}
	if !slices.Contains(status.Desktops, desktop) {
		return desktopReceipt{State: "unavailable", Reason: "desktop_tool_unavailable"}
	}
	account := request.Account
	cmd := exec.CommandContext(ctx, "/bin/sh", linuxDesktopSetupArgs(account, linuxDesktopDisk(desktop))...)
	password := vncPasswordFile(request.Password)
	cmd.Stdin = bytes.NewReader(password[:])
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			switch exit.ExitCode() {
			case 42:
				return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
			case 43:
				return desktopReceipt{State: "unavailable", Reason: "desktop_port_busy"}
			case 45:
				return desktopReceipt{State: "unavailable", Reason: "desktop_tool_unavailable"}
			}
		}
		return desktopReceipt{State: "unavailable"}
	}
	if err := readDesktopRFB(ctx, linuxDesktopAddress, 2, func(conn io.ReadWriter) error {
		return authenticateVNC(conn, request.Password)
	}); err != nil {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		_ = removeLinuxDesktop(cleanup, linuxDesktopRoot, account.Marker)
		return desktopReceipt{State: "unavailable"}
	}
	return desktopReceipt{State: "ready", Port: 5900, Desktop: desktop, Desktops: status.Desktops}
}

func disableDesktop(ctx context.Context, request desktopRequest) desktopReceipt {
	account := request.Account
	passwd, err := os.ReadFile("/etc/passwd")
	if err != nil || !ownsDesktopAccount(string(passwd), account) {
		return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
	}
	unit := linuxDesktopUnit(account.Marker)
	unitDefinition, err := os.ReadFile(filepath.Join("/etc/systemd/system", unit+".service"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return desktopReceipt{State: "unavailable"}
	}
	if err == nil {
		lines := strings.Split(string(unitDefinition), "\n")
		if !slices.Contains(lines, "User="+account.Username) {
			return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
		}
		mount := "MountImages=" + linuxDesktopDisk(request.Desktop) + ":/opt/hitchlet-tools/remote-vnc:ro,noload,nosuid,nodev"
		if !slices.Contains(lines, mount) {
			status := inspectDesktop(ctx, account)
			if status.State == "ready" {
				return status
			}
			return desktopReceipt{State: "unavailable"}
		}
	}
	if err := removeLinuxDesktop(ctx, linuxDesktopRoot, account.Marker); err != nil {
		return desktopReceipt{State: "unavailable"}
	}
	status := inspectDesktop(ctx, account)
	return desktopReceipt{State: "available", Desktops: status.Desktops}
}

func ownsDesktopAccount(passwd string, account desktopAccount) bool {
	for _, line := range strings.Split(passwd, "\n") {
		fields := strings.SplitN(line, ":", 7)
		if len(fields) == 7 && fields[0] == account.Username && fields[2] == account.Principal &&
			fields[4] == "Hitchlet-managed-"+account.Marker {
			return true
		}
	}
	return false
}

// Retire removes the current device's Linux desktop unit and retained marker.
func Retire(ctx context.Context, directory, identity string) error {
	return retireLinuxDesktop(ctx, directory, identity, linuxDesktopRoot)
}

func retireLinuxDesktop(ctx context.Context, directory, identity, root string) error {
	if !relayID.MatchString(identity) {
		return nil
	}
	state, err := readDesktopAccount(directory)
	found := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	users, err := localDesktopAccounts(ctx)
	if err != nil {
		return err
	}
	marker, err := linuxDesktopRetireMarker(identity, state, found, users)
	if err != nil || marker == "" {
		return err
	}
	return removeLinuxDesktop(ctx, root, marker)
}

func linuxDesktopRetireMarker(identity string, state desktopAccountState, stateFound bool, users map[string]desktopAccount) (string, error) {
	if !relayID.MatchString(identity) {
		return "", nil
	}
	if stateFound {
		if state.Account.Marker != identity {
			return "", errors.New("desktop account belongs to another device")
		}
		if actual, exists := users[state.Account.Username]; exists {
			if actual.Marker != identity || (state.Account.Principal != "" && !sameDesktopAccount(actual, state.Account)) {
				return "", fmt.Errorf("desktop account %s changed", state.Account.Username)
			}
		}
		return identity, nil
	}
	for _, account := range users {
		if account.Marker == identity {
			return identity, nil
		}
	}
	return "", nil
}

func removeLinuxDesktop(ctx context.Context, root, marker string) error {
	if !relayID.MatchString(marker) {
		return errors.New("invalid desktop marker")
	}
	unit := linuxDesktopUnit(marker)
	unitPath := filepath.Join("/etc/systemd/system", unit+".service")
	if _, err := os.Stat(unitPath); err == nil {
		if err := exec.CommandContext(ctx, "systemctl", "disable", "--now", unit+".service").Run(); err != nil {
			return err
		}
		if err := service.RemoveFile(unitPath); err != nil {
			return err
		}
		if err := exec.CommandContext(ctx, "systemctl", "daemon-reload").Run(); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := service.RemoveFile(filepath.Join("/usr/local/lib/hitchlet", unit)); err != nil {
		return err
	}
	return removeLinuxDesktopState(root, marker)
}

func removeLinuxDesktopState(root, marker string) error {
	if !relayID.MatchString(marker) {
		return errors.New("invalid desktop marker")
	}
	dir := filepath.Join(root, marker)
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	for _, path := range []string{filepath.Join(dir, "passwd"), filepath.Join(dir, "passwd.new"), dir} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			if err == nil {
				return fmt.Errorf("desktop state remained at %s", path)
			}
			return err
		}
	}
	return nil
}

func vncPasswordFile(password string) [8]byte {
	// TigerVNC's password-file format uses this fixed DES key in DES bit order.
	cipher, _ := des.NewCipher([]byte{0xe8, 0x4a, 0xd6, 0x60, 0xc4, 0x72, 0x1a, 0xe0})
	var block [8]byte
	copy(block[:], password)
	cipher.Encrypt(block[:], block[:])
	return block
}

func authenticateVNC(conn io.ReadWriter, password string) error {
	var challenge [16]byte
	if _, err := io.ReadFull(conn, challenge[:]); err != nil {
		return err
	}
	key := []byte(password)
	for index := range key {
		key[index] = bits.Reverse8(key[index])
	}
	cipher, err := des.NewCipher(key)
	if err != nil {
		return err
	}
	cipher.Encrypt(challenge[:8], challenge[:8])
	cipher.Encrypt(challenge[8:], challenge[8:])
	if _, err := conn.Write(challenge[:]); err != nil {
		return err
	}
	var result [4]byte
	if _, err := io.ReadFull(conn, result[:]); err != nil {
		return err
	}
	if result != [4]byte{} {
		return errors.New("VNC did not accept the managed password")
	}
	return nil
}
