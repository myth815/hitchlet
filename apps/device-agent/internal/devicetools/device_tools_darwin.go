package devicetools

import (
	"context"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const deviceToolImageSuffix = ".dmg"

func mountDeviceTool(ctx context.Context, image, mountpoint string) (string, func(context.Context) error, error) {
	err := service.RunCommand(ctx, "/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mountpoint, image)
	if err != nil {
		return "", nil, err
	}
	return mountpoint, func(ctx context.Context) error {
		return service.RunCommand(ctx, "/usr/bin/hdiutil", "detach", mountpoint)
	}, nil
}
