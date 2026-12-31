//go:build !linux

package docker

import (
	"context"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

func ArchiveSource(context.Context, string, string) nativearchive.Resolve { return nil }

func RegisterArchiveStage(devicechannel.Client, map[string]devicechannel.CommandHandler, string) {}
