package main

import (
	"context"
	"errors"
	"io"
	"os"
	"time"
)

func deviceStateDirectory() string {
	return "/var/lib/hitchlet-device"
}

const installedDeviceBinary = "/usr/local/lib/hitchlet/hitchlet"
const systemdDeviceUnit = "hitchlet-device.service"
const systemdDevicePath = "/etc/systemd/system/" + systemdDeviceUnit

func installDeviceService(_ string) error {
	if err := installDeviceExecutable(installedDeviceBinary); err != nil {
		return err
	}
	const definition = `[Unit]
Description=Hitchlet device service
After=network.target

[Service]
ExecStart=/usr/local/lib/hitchlet/hitchlet agent
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
`
	if err := writeInstalledFile(systemdDevicePath, 0644, func(file io.Writer) error {
		_, err := io.WriteString(file, definition)
		return err
	}); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := runDeviceCommand(ctx, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	if err := runDeviceCommand(ctx, "systemctl", "enable", systemdDeviceUnit); err != nil {
		return err
	}
	return runDeviceCommand(ctx, "systemctl", "restart", systemdDeviceUnit)
}

func removeDeviceService() error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if _, err := os.Stat(systemdDevicePath); err == nil {
		if err := runDeviceCommand(ctx, "systemctl", "disable", systemdDeviceUnit); err != nil {
			return err
		}
		if err := removeDeviceFile(systemdDevicePath); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := runDeviceCommand(ctx, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	return removeDeviceFile(installedDeviceBinary)
}
