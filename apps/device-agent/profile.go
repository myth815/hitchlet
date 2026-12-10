package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/signal"
)

type profileCounters struct {
	CPUUsageMicros   uint64 `json:"cpuUsageMicros,omitempty"`
	MemoryLimitBytes uint64 `json:"memoryLimitBytes,omitempty"`
	MemoryBytes      uint64 `json:"memoryBytes,omitempty"`
	DiskReadBytes    uint64 `json:"diskReadBytes,omitempty"`
	DiskWriteBytes   uint64 `json:"diskWriteBytes,omitempty"`
	NetworkRxBytes   uint64 `json:"networkRxBytes,omitempty"`
	NetworkTxBytes   uint64 `json:"networkTxBytes,omitempty"`
}

type deviceProfileSample struct {
	Revision int             `json:"revision"`
	BootID   string          `json:"bootId"`
	UptimeMS uint64          `json:"uptimeMs"`
	Metrics  profileCounters `json:"metrics"`
}

// Hosts and leases use one executable. The lease session selects cgroup counters
// and the allocation-scoped reporting socket.
func profileCommand(out io.Writer, args []string) error {
	ctx, stop := signal.NotifyContext(context.Background(), deviceStopSignals()...)
	defer stop()
	session := os.Getenv("HITCHLET_PROFILE_SESSION")
	if len(args) == 0 && session != "" {
		return reportLeaseProfile(ctx, session)
	}
	if len(args) != 1 || args[0] != "--once" {
		return errors.New("usage: hitchlet profile --once")
	}
	if session != "" {
		sample, err := readLeaseProfileCounters()
		if err != nil {
			return err
		}
		return json.NewEncoder(out).Encode(sample)
	}
	sample := sampleDeviceProfile(1)
	if sample == nil {
		return errors.New("host counters unavailable")
	}
	return json.NewEncoder(out).Encode(sample.Metrics)
}
