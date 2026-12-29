package vm

import (
	"context"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func ObserveEngine(ctx context.Context) (string, error) {
	if locateTartForRuntime(ctx, service.StateDirectory()) != "" {
		return "tart", nil
	}
	return "", nil
}
