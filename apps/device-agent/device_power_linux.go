package main

import "context"

func scheduleDevicePower(ctx context.Context, action powerAction) error {
	verb := "poweroff"
	if action == powerRestart {
		verb = "reboot"
	}
	return runDeviceCommand(ctx, "/usr/bin/systemctl", "--no-block", verb)
}
