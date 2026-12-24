package power

import (
	"context"
	"os/exec"
)

func scheduleDevicePower(ctx context.Context, action powerAction) error {
	flag := "-h"
	if action == powerRestart {
		flag = "-r"
	}
	// Give the device channel time to report that shutdown was scheduled
	// before launchd tears down the connection.
	return exec.CommandContext(ctx, "/sbin/shutdown", flag, "+5s", "Hitchlet device maintenance").Run()
}
