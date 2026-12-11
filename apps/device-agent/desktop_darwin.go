package main

import (
	"context"
	"os/exec"
	"strings"
)

const desktopPlatform = "macos"

func inspectDesktop(ctx context.Context, account desktopAccount) desktopReceipt {
	if err := exec.CommandContext(ctx, "/usr/sbin/lsof", "-nP", "-sTCP:LISTEN", "-iTCP:5900").Run(); err != nil {
		return desktopReceipt{State: "manual", Reason: "macos_screen_sharing"}
	}
	record := "/Users/" + account.Username
	guid, err := exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-read", record, "GeneratedUID").Output()
	if err != nil || !strings.EqualFold(strings.TrimSpace(string(guid)), "GeneratedUID: "+account.Principal) {
		return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
	}
	name, err := exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-read", record, "RealName").Output()
	if err != nil || strings.Join(strings.Fields(string(name)), " ") != "RealName: Hitchlet-managed-"+account.Marker {
		return desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
	}
	if exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-read", "/Groups/com.apple.access_screensharing").Run() == nil {
		membership, err := exec.CommandContext(ctx, "/usr/sbin/dseditgroup", "-o", "checkmember", "-m", account.Username, "com.apple.access_screensharing").Output()
		if err != nil || !strings.HasPrefix(string(membership), "yes ") {
			return desktopReceipt{State: "manual", Reason: "macos_account_access"}
		}
	}
	return desktopReceipt{State: "ready", Port: 5900}
}

func enableDesktop(ctx context.Context, request desktopRequest) desktopReceipt {
	state := inspectDesktop(ctx, request.Account)
	if state.State != "ready" {
		return state
	}
	if err := readDesktopRFB(ctx, "127.0.0.1:5900", 30, nil); err != nil {
		return desktopReceipt{State: "manual", Reason: "macos_account_access"}
	}
	if err := exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-passwd", "/Users/"+request.Account.Username, request.Password).Run(); err != nil {
		return desktopReceipt{State: "unavailable"}
	}
	return state
}
