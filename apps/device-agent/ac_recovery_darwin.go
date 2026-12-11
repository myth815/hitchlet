package main

import (
	"context"
	"strings"
)

func nativeACRecovery(ctx context.Context) acRecoveryMode {
	settings, err := deviceCommandOutput(ctx, "/usr/bin/pmset", "-g")
	if err != nil {
		return acUnknown
	}
	return macACRecovery(settings)
}

// Power connect also covers a previously shut-down machine. Older Macs
// expose only the power-loss setting.
func macACRecovery(settings string) acRecoveryMode {
	var loss, connect string
	for _, line := range strings.Split(settings, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || (fields[0] != "autorestartatconnect" && fields[0] != "autorestart") {
			continue
		}
		if len(fields) < 2 || (fields[1] != "0" && fields[1] != "1") {
			return acUnknown
		}
		if fields[0] == "autorestartatconnect" {
			connect = fields[1]
		} else {
			loss = fields[1]
		}
	}
	if connect == "1" {
		return acAlways
	}
	switch loss {
	case "1":
		return acLastState
	case "0":
		return acOff
	}
	return acUnknown
}
