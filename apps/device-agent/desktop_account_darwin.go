package main

import (
	"context"
	"errors"
	"os/exec"
	"strconv"
	"strings"
)

const sharingGroup = "com.apple.access_screensharing"

func localDesktopAccounts(ctx context.Context) (map[string]desktopAccount, error) {
	list, err := deviceCommandOutput(ctx, "/usr/bin/dscl", ".", "-list", "/Users", "GeneratedUID")
	if err != nil {
		return nil, err
	}
	users := make(map[string]desktopAccount)
	for _, line := range strings.Split(list, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || !desktopUser.MatchString(strings.ToLower(fields[0])) {
			continue
		}
		value, err := deviceCommandOutput(ctx, "/usr/bin/dscl", ".", "-read", "/Users/"+fields[0], "RealName")
		if err != nil {
			return nil, err
		}
		description := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(value), "RealName:"))
		user := markedDesktopAccount(fields[0], fields[1], description, accountMarkerPrefix)
		users[user.Username] = user
	}
	return users, nil
}

func createLocalDesktopAccount(ctx context.Context, account desktopAccount, password string) error {
	// A regular local account is sufficient. The Go service retains system privileges.
	cmd := exec.CommandContext(ctx, "/usr/sbin/sysadminctl", "-addUser", account.Username,
		"-fullName", accountMarkerPrefix+account.Marker, "-password", "-")
	cmd.Stdin = strings.NewReader(password + "\n")
	return cmd.Run()
}

func removeLocalDesktopAccount(ctx context.Context, account desktopAccount) error {
	record := "/Users/" + account.Username
	uidOutput, err := deviceCommandOutput(ctx, "/usr/bin/dscl", ".", "-read", record, "UniqueID")
	if err != nil {
		return err
	}
	uid, err := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(uidOutput, "UniqueID:")))
	if err != nil || uid < 501 {
		return errors.New("invalid managed desktop UID")
	}
	if exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-read", "/Groups/"+sharingGroup).Run() == nil {
		_ = exec.CommandContext(ctx, "/usr/sbin/dseditgroup", "-o", "edit", "-d", account.Username, "-t", "user", sharingGroup).Run()
	}
	// Close the managed user's desktop and background processes before removing its home.
	_ = exec.CommandContext(ctx, "/bin/launchctl", "bootout", "gui/"+strconv.Itoa(uid)).Run()
	_ = exec.CommandContext(ctx, "/usr/bin/pkill", "-TERM", "-u", strconv.Itoa(uid)).Run()
	if err := runDeviceCommand(ctx, "/usr/sbin/sysadminctl", "-deleteUser", account.Username); err != nil {
		return err
	}
	users, err := localDesktopAccounts(ctx)
	if err != nil {
		return err
	}
	if _, found := users[account.Username]; found {
		return errors.New("managed macOS desktop account was not removed")
	}
	return nil
}

func restoreManagedDesktop(context.Context, string) error { return nil }

func inspectUnboundDesktop(ctx context.Context) desktopReceipt {
	if err := readDesktopRFB(ctx, "127.0.0.1:5900", 30, nil); err != nil {
		return desktopReceipt{State: "manual", Reason: "macos_screen_sharing"}
	}
	return desktopReceipt{State: "available"}
}

func enableBoundDesktop(ctx context.Context, _ string, request desktopRequest) desktopReceipt {
	if inspectUnboundDesktop(ctx).State != "available" {
		return desktopReceipt{State: "manual", Reason: "macos_screen_sharing"}
	}
	if exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-read", "/Groups/"+sharingGroup).Run() == nil {
		if err := runDeviceCommand(ctx, "/usr/sbin/dseditgroup", "-o", "edit", "-a",
			request.Account.Username, "-t", "user", sharingGroup); err != nil {
			return desktopReceipt{State: "manual", Reason: "macos_account_access"}
		}
	}
	if err := exec.CommandContext(ctx, "/usr/bin/dscl", ".", "-passwd", "/Users/"+request.Account.Username, request.Password).Run(); err != nil {
		return desktopReceipt{State: "unavailable"}
	}
	return desktopReceipt{State: "ready", Port: 5900}
}
