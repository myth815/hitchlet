package power

import (
	"context"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func scheduleDevicePower(ctx context.Context, action powerAction) error {
	verb := "poweroff"
	if action == powerRestart {
		verb = "reboot"
	}
	return service.RunCommand(ctx, "/usr/bin/systemctl", "--no-block", verb)
}
