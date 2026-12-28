package service

import (
	"context"
	"io"
	"time"
)

func StateDirectory() string {
	return "/Library/Application Support/Hitchlet/Device"
}

const installedDeviceBinary = "/usr/local/lib/hitchlet/hitchlet"
const launchdLabel = "io.hitchlet.device"
const launchdPlist = "/Library/LaunchDaemons/" + launchdLabel + ".plist"
const launchdLog = "/var/log/hitchlet-device.log"

func installDeviceService(_ string) error {
	if err := InstallExecutable(installedDeviceBinary); err != nil {
		return err
	}
	const definition = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>io.hitchlet.device</string>
    <key>ProgramArguments</key>
    <array><string>/usr/local/lib/hitchlet/hitchlet</string><string>agent</string></array>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
    <key>EnvironmentVariables</key>
    <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
    <key>StandardErrorPath</key><string>` + launchdLog + `</string>
</dict>
</plist>
`
	if err := WriteInstalledFile(launchdPlist, 0644, func(file io.Writer) error {
		_, err := io.WriteString(file, definition)
		return err
	}); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := CommandOutput(ctx, "/bin/launchctl", "print", "system/"+launchdLabel); err == nil {
		if err := RunCommand(ctx, "/bin/launchctl", "bootout", "system/"+launchdLabel); err != nil {
			return err
		}
	}
	return RunCommand(ctx, "/bin/launchctl", "bootstrap", "system", launchdPlist)
}

func RemoveService() error {
	if err := RemoveFile(launchdPlist); err != nil {
		return err
	}
	if err := RemoveFile(installedDeviceBinary); err != nil {
		return err
	}
	if err := RemoveFile(launchdLog); err != nil {
		return err
	}
	// Removing the plist alone leaves the job registered until the next boot.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return RunCommand(ctx, "/bin/launchctl", "bootout", "system/"+launchdLabel)
}
