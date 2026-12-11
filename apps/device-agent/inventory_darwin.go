package main

import (
	"context"
	"path/filepath"
	"strconv"
	"syscall"
)

func readNativeInventory(ctx context.Context, facts *deviceInventory) error {
	var err error
	facts.Version, err = deviceCommandOutput(ctx, "/usr/bin/sw_vers", "-productVersion")
	if err != nil {
		return err
	}
	size, err := deviceCommandOutput(ctx, "/usr/sbin/sysctl", "-n", "hw.memsize")
	if err != nil {
		return err
	}
	bytes, err := strconv.ParseUint(size, 10, 64)
	if err != nil {
		return err
	}
	facts.MemoryMiB = bytes / (1024 * 1024)
	if cpu, err := deviceCommandOutput(ctx, "/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"); err == nil && cpu != "" {
		facts.CPU = cpu
	}
	var fs syscall.Statfs_t
	if err := syscall.Statfs("/", &fs); err != nil {
		return err
	}
	facts.DiskMiB = fs.Blocks * uint64(fs.Bsize) / (1024 * 1024)
	return nil
}

func observeVMEngine(ctx context.Context) string {
	for _, candidate := range []string{filepath.Join(deviceStateDirectory(), "engines", "tart"), "/opt/homebrew/bin/tart", "/usr/local/bin/tart"} {
		if _, err := deviceCommandOutput(ctx, candidate, "--version"); err == nil {
			return "tart"
		}
	}
	return ""
}
