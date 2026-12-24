package desktop

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const sharingGroup = "com.apple.access_screensharing"
const ardKickstart = "/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart"
const ardLaunchMarker = "/Library/Application Support/Apple/Remote Desktop/RemoteManagement.launchd"

func macRemoteManagementEnabled() bool {
	state, err := os.ReadFile(ardLaunchMarker)
	return err == nil && strings.TrimSpace(string(state)) == "enabled"
}

func macARDPrivileges(ctx context.Context, record string) uint32 {
	raw, err := service.CommandOutput(ctx, "/usr/bin/dscl", ".", "-read", record, "naprivs")
	if err != nil {
		return 0
	}
	return parseMacARDPrivileges(raw)
}

func parseMacARDPrivileges(output string) uint32 {
	output = strings.TrimPrefix(strings.TrimSpace(output), "dsAttrTypeNative:")
	raw, ok := strings.CutPrefix(output, "naprivs:")
	if !ok {
		return 0
	}
	mask, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil {
		return 0
	}
	return uint32(mask)
}

const macARDAccess = 0x80000000
const macARDObserveOnly = 0x100
const macARDControl = 0x02

func macARDCanControl(privileges uint32) bool {
	const mask = macARDAccess | macARDObserveOnly | macARDControl
	return privileges&mask == macARDAccess|macARDControl
}

func setMacARDControl(ctx context.Context, account desktopAccount, enabled bool) error {
	args := []string{"-configure", "-users", account.Username, "-access", "-off", "-privs", "-none"}
	if enabled {
		args = []string{"-configure", "-users", account.Username, "-access", "-on", "-privs", "-ControlObserve"}
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return service.RunCommand(ctx, ardKickstart, args...)
}

func macSharingGroupExists(ctx context.Context) bool {
	return service.RunCommand(ctx, "/usr/bin/dscl", ".", "-read", "/Groups/"+sharingGroup) == nil
}

func macSharingMember(ctx context.Context, name string) bool {
	output, err := service.CommandOutput(ctx, "/usr/sbin/dseditgroup", "-o", "checkmember", "-m", name, sharingGroup)
	return err == nil && strings.HasPrefix(output, "yes ")
}

func localDesktopAccounts(ctx context.Context) (map[string]desktopAccount, error) {
	list, err := service.CommandOutput(ctx, "/usr/bin/dscl", ".", "-list", "/Users", "GeneratedUID")
	if err != nil {
		return nil, err
	}
	users := make(map[string]desktopAccount)
	for _, line := range strings.Split(list, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || !desktopUser.MatchString(strings.ToLower(fields[0])) {
			continue
		}
		value, err := service.CommandOutput(ctx, "/usr/bin/dscl", ".", "-read", "/Users/"+fields[0], "RealName")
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
	uidOutput, err := service.CommandOutput(ctx, "/usr/bin/dscl", ".", "-read", record, "UniqueID")
	if err != nil {
		return err
	}
	uid, err := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(uidOutput, "UniqueID:")))
	if err != nil || uid < 501 {
		return errors.New("invalid managed desktop UID")
	}
	var accessErr error
	if macARDPrivileges(ctx, record) != 0 {
		accessErr = setMacARDControl(ctx, account, false)
		if accessErr == nil && macARDPrivileges(ctx, record)&macARDAccess != 0 {
			accessErr = errors.New("ARD access remained enabled")
		}
	}
	if macSharingMember(ctx, account.Username) {
		accessErr = errors.Join(accessErr, service.RunCommand(ctx, "/usr/sbin/dseditgroup", "-o", "edit", "-d", account.Username, "-t", "user", sharingGroup))
		if macSharingMember(ctx, account.Username) {
			accessErr = errors.Join(accessErr, errors.New("Screen Sharing access remained enabled"))
		}
	}
	// The existing password must stop working even if macOS requires an
	// administrator to finish deleting the record interactively.
	var randomPassword [24]byte
	rand.Read(randomPassword[:])
	revokeErr := service.RunCommand(ctx, "/usr/bin/dscl", ".", "-passwd", record, base64.RawURLEncoding.EncodeToString(randomPassword[:])+"aA1!")
	// Drain only the verified local user's own launch domains and processes.
	uidString := strconv.Itoa(uid)
	_ = service.RunCommand(ctx, "/bin/launchctl", "bootout", "gui/"+uidString)
	_ = service.RunCommand(ctx, "/bin/launchctl", "bootout", "user/"+uidString)
	_ = service.RunCommand(ctx, "/usr/bin/pkill", "-TERM", "-u", uidString)
	deleteErr := deleteMacDesktopAccount(ctx, account, uid, record)
	users, err := localDesktopAccounts(ctx)
	if err != nil {
		return err
	}
	if _, found := users[account.Username]; found {
		if revokeErr != nil || accessErr != nil {
			return errors.Join(errors.New("could not revoke the managed desktop access"), revokeErr, accessErr, deleteErr)
		}
		return fmt.Errorf("%w: delete %s in macOS Users & Groups as an administrator", ErrCleanupPending, account.Username)
	}
	return nil
}

func deleteMacDesktopAccount(ctx context.Context, account desktopAccount, uid int, record string) error {
	home, err := service.CommandOutput(ctx, "/usr/bin/dscl", ".", "-read", record, "NFSHomeDirectory")
	if err != nil {
		return err
	}
	if strings.TrimSpace(home) != "NFSHomeDirectory: "+record {
		return errors.New("managed desktop home path changed")
	}
	args := []string{"-deleteUser", account.Username}
	info, err := os.Lstat(record)
	switch {
	case errors.Is(err, os.ErrNotExist):
		// The default deletion path can fail before removing the record
		// when the user has never logged in and has no home.
		args = append(args, "-keepHome")
	case err != nil:
		return err
	default:
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !info.IsDir() || !ok || stat.Uid != uint32(uid) {
			return errors.New("managed desktop home ownership changed")
		}
	}
	removeCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return service.RunCommand(removeCtx, "/usr/sbin/sysadminctl", args...)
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
	if macRemoteManagementEnabled() {
		record := "/Users/" + request.Account.Username
		if !macARDCanControl(macARDPrivileges(ctx, record)) {
			if err := setMacARDControl(ctx, request.Account, true); err != nil ||
				!macARDCanControl(macARDPrivileges(ctx, record)) {
				return desktopReceipt{State: "manual", Reason: "macos_account_access"}
			}
		}
	} else if macSharingGroupExists(ctx) && !macSharingMember(ctx, request.Account.Username) {
		if err := service.RunCommand(ctx, "/usr/sbin/dseditgroup", "-o", "edit", "-a",
			request.Account.Username, "-t", "user", sharingGroup); err != nil {
			return desktopReceipt{State: "manual", Reason: "macos_account_access"}
		}
	}
	if err := service.RunCommand(ctx, "/usr/bin/dscl", ".", "-passwd", "/Users/"+request.Account.Username, request.Password); err != nil {
		return desktopReceipt{State: "unavailable"}
	}
	return verifyMacDesktop(ctx, request)
}
