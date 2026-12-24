package desktop

import (
	"context"
	"io"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const Platform = "macos"

func inspectDesktop(ctx context.Context, account desktopAccount) desktopReceipt {
	if err := service.RunCommand(ctx, "/usr/sbin/lsof", "-nP", "-sTCP:LISTEN", "-iTCP:5900"); err != nil {
		return desktopReceipt{State: "manual", Reason: "macos_screen_sharing"}
	}
	record := "/Users/" + account.Username
	guid, err := service.CommandOutput(ctx, "/usr/bin/dscl", ".", "-read", record, "GeneratedUID")
	if err != nil || !strings.EqualFold(strings.TrimSpace(guid), "GeneratedUID: "+account.Principal) {
		return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
	}
	name, err := service.CommandOutput(ctx, "/usr/bin/dscl", ".", "-read", record, "RealName")
	if err != nil || strings.Join(strings.Fields(name), " ") != "RealName: Hitchlet-managed-"+account.Marker {
		return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
	}
	if macRemoteManagementEnabled() {
		if !macARDCanControl(macARDPrivileges(ctx, record)) {
			return desktopReceipt{State: "manual", Reason: "macos_account_access"}
		}
	} else if macSharingGroupExists(ctx) && !macSharingMember(ctx, account.Username) {
		return desktopReceipt{State: "manual", Reason: "macos_account_access"}
	}
	return desktopReceipt{State: "ready", Port: 5900}
}

func verifyMacDesktop(ctx context.Context, request desktopRequest) desktopReceipt {
	if err := readDesktopRFB(ctx, "127.0.0.1:5900", 30, func(conn io.ReadWriter) error {
		return authenticateMacDesktop(conn, request.Account.Username, request.Password)
	}); err != nil {
		return desktopReceipt{State: "manual", Reason: "macos_account_access"}
	}
	return desktopReceipt{State: "ready", Port: 5900}
}

func enableDesktop(ctx context.Context, request desktopRequest) desktopReceipt {
	state := inspectDesktop(ctx, request.Account)
	if state.State != "ready" {
		return state
	}
	if err := service.RunCommand(ctx, "/usr/bin/dscl", ".", "-passwd", "/Users/"+request.Account.Username, request.Password); err != nil {
		return desktopReceipt{State: "unavailable"}
	}
	return verifyMacDesktop(ctx, request)
}
