package main

import (
	"context"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func observeVMEngine(ctx context.Context) string {
	if locateTartForRuntime(ctx, service.StateDirectory()) != "" {
		return "tart"
	}
	return ""
}
