package main

import (
	"context"
	"os"
	"strconv"
	"strings"
	"syscall"
)

func readNativeInventory(ctx context.Context, facts *deviceInventory) error {
	data, err := os.ReadFile("/etc/os-release")
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	for _, line := range strings.Split(string(data), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if ok && key == "PRETTY_NAME" {
			facts.Version = strings.Trim(value, "\"'")
		}
	}
	if facts.Version == "" {
		facts.Version, err = deviceCommandOutput(ctx, "uname", "-sr")
		if err != nil {
			return err
		}
	}
	data, err = os.ReadFile("/proc/meminfo")
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == "MemTotal:" {
			kib, err := strconv.ParseUint(fields[1], 10, 64)
			if err != nil {
				return err
			}
			facts.MemoryMiB = kib / 1024
			break
		}
	}
	if data, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			key, value, _ := strings.Cut(line, ":")
			if strings.TrimSpace(key) == "model name" && strings.TrimSpace(value) != "" {
				facts.CPU = strings.TrimSpace(value)
				break
			}
		}
	}
	var fs syscall.Statfs_t
	if err := syscall.Statfs("/", &fs); err != nil {
		return err
	}
	facts.DiskMiB = fs.Blocks * uint64(fs.Bsize) / (1024 * 1024)
	if _, err := os.Stat("/dev/kvm"); err == nil {
		facts.Backends = append(facts.Backends, "kvm")
	}
	return nil
}

func observeVMEngine(context.Context) string { return "" }
