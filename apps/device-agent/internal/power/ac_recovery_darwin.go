package power

import (
	"context"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func nativeACRecovery(ctx context.Context) host.ACRecoveryMode {
	settings, err := service.CommandOutput(ctx, "/usr/bin/pmset", "-g")
	if err != nil {
		return host.ACRecoveryUnknown
	}
	return macACRecovery(settings)
}

// Power connect also covers a previously shut-down machine. Older Macs
// expose only the power-loss setting.
func macACRecovery(settings string) host.ACRecoveryMode {
	var loss, connect string
	for _, line := range strings.Split(settings, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || (fields[0] != "autorestartatconnect" && fields[0] != "autorestart") {
			continue
		}
		if len(fields) < 2 || (fields[1] != "0" && fields[1] != "1") {
			return host.ACRecoveryUnknown
		}
		if fields[0] == "autorestartatconnect" {
			connect = fields[1]
		} else {
			loss = fields[1]
		}
	}
	if connect == "1" {
		return host.ACRecoveryAlways
	}
	switch loss {
	case "1":
		return host.ACRecoveryLastState
	case "0":
		return host.ACRecoveryOff
	}
	return host.ACRecoveryUnknown
}
