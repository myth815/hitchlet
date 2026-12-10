package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func sampleDeviceProfile(revision int) *deviceProfileSample {
	bootID, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return nil
	}
	time, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return nil
	}
	fields := strings.Fields(string(time))
	if len(fields) == 0 {
		return nil
	}
	seconds, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || seconds < 0 {
		return nil
	}
	metrics := profileCounters{}
	if data, err := os.ReadFile("/proc/stat"); err == nil {
		first, _, _ := strings.Cut(string(data), "\n")
		values := strings.Fields(first)
		if len(values) >= 9 && values[0] == "cpu" {
			for _, i := range []int{1, 2, 3, 6, 7, 8} {
				metrics.CPUUsageMicros += profileNumber(values[i]) * 10_000
			}
		}
	}
	if data, err := os.ReadFile("/proc/meminfo"); err == nil {
		var total, available uint64
		for _, line := range strings.Split(string(data), "\n") {
			values := strings.Fields(line)
			if len(values) < 2 {
				continue
			}
			switch values[0] {
			case "MemTotal:":
				total = profileNumber(values[1])
			case "MemAvailable:":
				available = profileNumber(values[1])
			}
		}
		if total >= available {
			metrics.MemoryBytes = (total - available) * 1024
		}
	}
	if data, err := os.ReadFile("/proc/diskstats"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			values := strings.Fields(line)
			if len(values) < 10 {
				continue
			}
			name := values[2]
			block := filepath.Join("/sys/block", name)
			if strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "ram") {
				continue
			}
			if slaves, err := os.ReadDir(filepath.Join(block, "slaves")); err == nil && len(slaves) == 0 {
				metrics.DiskReadBytes += profileNumber(values[5]) * 512
				metrics.DiskWriteBytes += profileNumber(values[9]) * 512
			}
		}
	}
	metrics.NetworkRxBytes, metrics.NetworkTxBytes = profileNetworkTraffic(func(name string) bool {
		_, err := os.Stat(filepath.Join("/sys/class/net", name, "device"))
		return err == nil
	})
	return &deviceProfileSample{
		Revision: revision,
		BootID:   strings.TrimSpace(string(bootID)),
		UptimeMS: uint64(seconds * 1000),
		Metrics:  metrics,
	}
}

func profileNetworkTraffic(include func(string) bool) (rx, tx uint64) {
	if data, err := os.ReadFile("/proc/net/dev"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			name, tail, ok := strings.Cut(line, ":")
			values := strings.Fields(tail)
			if !ok || len(values) < 9 {
				continue
			}
			if include(strings.TrimSpace(name)) {
				rx += profileNumber(values[0])
				tx += profileNumber(values[8])
			}
		}
	}
	return rx, tx
}

func profileNumber(value string) uint64 {
	number, _ := strconv.ParseUint(value, 10, 64)
	return number
}
