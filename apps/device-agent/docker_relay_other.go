//go:build !linux

package main

import (
	"context"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

func dockerChannelHandlers(context.Context, devicechannel.Client, string) map[string]deviceCommandHandler {
	return nil
}

func retireManagedDocker(context.Context, string) error { return nil }
