package desktop

import (
	"context"
	"os"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func localDesktopAccounts(_ context.Context) (map[string]desktopAccount, error) {
	passwd, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return nil, err
	}
	users := make(map[string]desktopAccount)
	for _, line := range strings.Split(string(passwd), "\n") {
		fields := strings.SplitN(line, ":", 7)
		if len(fields) == 7 && desktopUser.MatchString(fields[0]) {
			users[fields[0]] = markedDesktopAccount(fields[0], fields[2], fields[4], accountMarkerPrefix)
		}
	}
	return users, nil
}

func createLocalDesktopAccount(ctx context.Context, account desktopAccount, _ string) error {
	return service.RunCommand(ctx, "useradd", "--create-home", "--comment", accountMarkerPrefix+account.Marker, "--shell", "/bin/sh", account.Username)
}

func removeLocalDesktopAccount(ctx context.Context, account desktopAccount) error {
	return service.RunCommand(ctx, "userdel", "--remove", account.Username)
}

func restoreManagedDesktop(context.Context, string) error { return nil }

func inspectUnboundDesktop(ctx context.Context) desktopReceipt {
	return inspectDesktop(ctx, desktopAccount{})
}

func enableBoundDesktop(ctx context.Context, _ string, request desktopRequest) desktopReceipt {
	return enableDesktop(ctx, request)
}
