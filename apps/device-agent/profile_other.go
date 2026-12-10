//go:build darwin || windows

package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/net"
)

type deviceBoot struct {
	id string
	at time.Time
}

var nativeDeviceBoot = sync.OnceValues(func() (deviceBoot, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	seconds, err := host.BootTimeWithContext(ctx)
	if err != nil {
		return deviceBoot{}, err
	}
	name, err := os.Hostname()
	if err != nil {
		return deviceBoot{}, err
	}
	hash := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%d", name, seconds)))
	hash[6] = hash[6]&0x0f | 0x50
	hash[8] = hash[8]&0x3f | 0x80
	return deviceBoot{
		id: fmt.Sprintf("%x-%x-%x-%x-%x", hash[0:4], hash[4:6], hash[6:8], hash[8:10], hash[10:16]),
		at: time.Unix(int64(seconds), 0),
	}, nil
})

func sampleDeviceProfile(revision int) *deviceProfileSample {
	boot, err := nativeDeviceBoot()
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var metrics profileCounters
	if counters, err := cpu.TimesWithContext(ctx, false); err == nil && len(counters) > 0 {
		cpu := counters[0]
		busy := cpu.User + cpu.System + cpu.Nice + cpu.Irq + cpu.Softirq + cpu.Steal
		metrics.CPUUsageMicros = uint64(busy * 1_000_000)
	}
	if memory, err := mem.VirtualMemoryWithContext(ctx); err == nil && memory.Total >= memory.Available {
		metrics.MemoryBytes = memory.Total - memory.Available
	}
	if counters, err := disk.IOCountersWithContext(ctx); err == nil {
		for name, counter := range counters {
			if name == "_Total" && len(counters) > 1 {
				continue
			}
			metrics.DiskReadBytes += counter.ReadBytes
			metrics.DiskWriteBytes += counter.WriteBytes
		}
	}
	if counters, err := net.IOCountersWithContext(ctx, false); err == nil && len(counters) > 0 {
		metrics.NetworkRxBytes = counters[0].BytesRecv
		metrics.NetworkTxBytes = counters[0].BytesSent
	}
	return &deviceProfileSample{
		Revision: revision,
		BootID:   boot.id,
		UptimeMS: uint64(max(time.Since(boot.at).Milliseconds(), 0)),
		Metrics:  metrics,
	}
}
