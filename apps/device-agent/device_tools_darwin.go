package main

import "context"

const deviceToolImageSuffix = ".dmg"

func mountDeviceTool(ctx context.Context, image, mountpoint string) (string, func(context.Context) error, error) {
	err := runDeviceCommand(ctx, "/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mountpoint, image)
	if err != nil {
		return "", nil, err
	}
	return mountpoint, func(ctx context.Context) error {
		return runDeviceCommand(ctx, "/usr/bin/hdiutil", "detach", mountpoint)
	}, nil
}
