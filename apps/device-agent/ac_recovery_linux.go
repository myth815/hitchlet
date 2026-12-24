package main

import (
	"context"
	"os"
	"path/filepath"
)

func nativeACRecovery(ctx context.Context) acRecoveryMode {
	return linuxACRecovery(ctx, "/sys/class/firmware-attributes")
}

func linuxACRecovery(ctx context.Context, root string) acRecoveryMode {
	dirs, _ := filepath.Glob(filepath.Join(root, "*", "attributes", "*"))
	var rows []firmwareSetting
	for _, dir := range dirs {
		if ctx.Err() != nil {
			return acUnknown
		}
		name := filepath.Base(dir)
		if !isACSetting(name) {
			label, _ := os.ReadFile(filepath.Join(dir, "display_name"))
			name = string(label)
			if !isACSetting(name) {
				continue
			}
		}
		value, err := os.ReadFile(filepath.Join(dir, "current_value"))
		if err == nil {
			rows = append(rows, firmwareSetting{Name: name, Value: string(value)})
		}
	}
	return firmwareACRecovery(rows, acUnknown)
}
