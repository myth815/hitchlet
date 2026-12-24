package vm

import (
	"context"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func ObserveEngine(ctx context.Context) string {
	out, err := service.CommandOutput(ctx, windowsPowerShell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
		`$ErrorActionPreference = 'Stop'; (Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All).State.ToString()`)
	if err == nil && out == "Enabled" {
		return "hyperv"
	}
	return ""
}
