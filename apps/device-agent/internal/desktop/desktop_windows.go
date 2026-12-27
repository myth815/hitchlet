package desktop

import (
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"os/exec"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const Platform = "windows"

//go:embed desktop/rdp.ps1
var windowsDesktopSetup string

func inspectDesktop(ctx context.Context, account desktopAccount) desktopReceipt {
	return windowsDesktop(ctx, desktopRequest{Action: "inspect", Account: account})
}

func enableDesktop(ctx context.Context, request desktopRequest) desktopReceipt {
	return windowsDesktop(ctx, request)
}

func windowsDesktop(ctx context.Context, request desktopRequest) desktopReceipt {
	units := utf16.Encode([]rune(windowsDesktopSetup))
	program := make([]byte, 2*len(units))
	for index, unit := range units {
		binary.LittleEndian.PutUint16(program[index*2:], unit)
	}
	cmd := exec.CommandContext(ctx, service.WindowsPowerShell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", base64.StdEncoding.EncodeToString(program))
	cmd.Env = append(cmd.Environ(),
		"HITCHLET_DESKTOP_ACTION="+request.Action,
		"HITCHLET_DESKTOP_USER="+request.Account.Username,
		"HITCHLET_DESKTOP_PRINCIPAL="+request.Account.Principal,
		"HITCHLET_DESKTOP_MARKER="+request.Account.Marker,
		"HITCHLET_DESKTOP_PASSWORD="+request.Password,
	)
	output, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			switch exit.ExitCode() {
			case 42:
				return desktopReceipt{State: "unsupported", Reason: "windows_edition"}
			case 43:
				return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
			}
		}
		return desktopReceipt{State: "unavailable"}
	}
	if port, err := strconv.Atoi(strings.TrimSpace(string(output))); err == nil && port > 0 && port <= 65535 {
		return desktopReceipt{State: "ready", Port: port}
	}
	return desktopReceipt{State: "available"}
}
