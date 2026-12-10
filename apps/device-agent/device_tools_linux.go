package main

import "context"

const deviceToolImageSuffix = ".ext4"

func mountDeviceTool(ctx context.Context, image, mountpoint string) (string, func(context.Context) error, error) {
	err := runDeviceCommand(ctx, "mount", "-t", "ext4", "-o", "loop,ro,noload,nodev,nosuid,noexec", image, mountpoint)
	if err != nil {
		return "", nil, err
	}
	return mountpoint, func(ctx context.Context) error {
		return runDeviceCommand(ctx, "umount", mountpoint)
	}, nil
}
