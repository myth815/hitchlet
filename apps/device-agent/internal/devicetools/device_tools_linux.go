package devicetools

import (
	"context"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const deviceToolImageSuffix = ".ext4"

func mountDeviceTool(ctx context.Context, image, mountpoint string) (string, func(context.Context) error, error) {
	err := service.RunCommand(ctx, "mount", "-t", "ext4", "-o", "loop,ro,noload,nodev,nosuid,noexec", image, mountpoint)
	if err != nil {
		return "", nil, err
	}
	return mountpoint, func(ctx context.Context) error {
		return service.RunCommand(ctx, "umount", mountpoint)
	}, nil
}
