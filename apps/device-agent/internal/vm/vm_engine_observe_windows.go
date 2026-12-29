package vm

import (
	"context"
	"errors"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func ObserveEngine(ctx context.Context) (string, error) {
	state, err := runRoleProbe(ctx, service.WindowsPowerShell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", hyperVFeatureState)
	if err != nil {
		return "", err
	}
	return parseHyperVRole(state)
}

func parseHyperVRole(state string) (string, error) {
	switch strings.TrimSpace(state) {
	case "Enabled":
		return "hyperv", nil
	case "Disabled", "DisabledWithPayloadRemoved":
		return "", nil
	default:
		// Pending, unavailable or unrecognized output is not a disabled role.
		return "", errors.New("Hyper-V role state is inconclusive")
	}
}
