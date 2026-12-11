package main

import (
	"context"
	"os/exec"
)

func scheduleDevicePower(ctx context.Context, action powerAction) error {
	flag := "-h"
	if action == powerRestart {
		flag = "-r"
	}
	return exec.CommandContext(ctx, "/sbin/shutdown", flag, "now", "Hitchlet device maintenance").Run()
}
