package vm

import "context"

func ObserveEngine(ctx context.Context) string {
	state, err := windowsHyperVCommand(ctx, hyperVFeatureState)
	if err == nil && state == "Enabled" {
		return "hyperv"
	}
	return ""
}
