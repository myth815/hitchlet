package main

import (
	"context"
	"crypto/des"
	_ "embed"
	"errors"
	"io"
	"math/bits"
	"os"
	"os/exec"
	"strings"
	"time"
)

const desktopPlatform = "linux"
const linuxDesktopAddress = "127.0.0.1:5900"

//go:embed desktop/tigervnc.sh
var linuxDesktopSetup string

func inspectDesktop(ctx context.Context, account desktopAccount) desktopReceipt {
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return desktopReceipt{State: "unsupported", Reason: "linux_system"}
	}
	if _, err := exec.LookPath("apt-get"); err != nil {
		return desktopReceipt{State: "unsupported", Reason: "linux_system"}
	}
	check, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	unit := "hitchlet-vnc-" + account.Marker
	if exec.CommandContext(check, "systemctl", "is-active", "--quiet", unit).Run() == nil {
		listeners, err := exec.CommandContext(check, "ss", "-Hln4t", "sport = :5900").Output()
		if err == nil && strings.Contains(string(listeners), linuxDesktopAddress+" ") {
			return desktopReceipt{State: "ready", Port: 5900}
		}
	}
	return desktopReceipt{State: "available"}
}

func enableDesktop(ctx context.Context, request desktopRequest) desktopReceipt {
	if status := inspectDesktop(ctx, request.Account); status.State == "unsupported" {
		return status
	}
	account := request.Account
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", linuxDesktopSetup, "hitchlet-vnc", account.Username, account.Principal, account.Marker)
	cmd.Stdin = strings.NewReader(request.Password + "\n")
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			switch exit.ExitCode() {
			case 42:
				return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
			case 43:
				return desktopReceipt{State: "unavailable", Reason: "desktop_port_busy"}
			}
		}
		return desktopReceipt{State: "unavailable"}
	}
	if err := readDesktopRFB(ctx, linuxDesktopAddress, 2, func(conn io.ReadWriter) error {
		return authenticateVNC(conn, request.Password)
	}); err != nil {
		return desktopReceipt{State: "unavailable"}
	}
	return desktopReceipt{State: "ready", Port: 5900}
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
