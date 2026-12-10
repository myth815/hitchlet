package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type leaseProfileReport struct {
	Session  string `json:"session"`
	Sequence int    `json:"sequence"`
	Sample   struct {
		ObservedAtMs int64 `json:"observedAtMs"`
		profileCounters
	} `json:"sample"`
	SampleAgeMS int64 `json:"sampleAgeMs"`
}

func leaseCgroup() (string, error) {
	const root = "/sys/fs/cgroup"
	group, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(group), "\n") {
		path, found := strings.CutPrefix(line, "0::")
		if found && filepath.IsAbs(path) {
			return filepath.Join(root, path), nil
		}
	}
	return "", errors.New("lease profiling requires cgroup v2 counters")
}

func readLeaseProfileCounters() (profileCounters, error) {
	var counters profileCounters
	group, err := leaseCgroup()
	if err != nil {
		return counters, err
	}
	cpu, err := os.ReadFile(filepath.Join(group, "cpu.stat"))
	if err != nil {
		return counters, err
	}
	for _, line := range strings.Split(string(cpu), "\n") {
		if value, found := strings.CutPrefix(line, "usage_usec "); found {
			counters.CPUUsageMicros = profileNumber(strings.TrimSpace(value))
		}
	}
	if value, err := os.ReadFile(filepath.Join(group, "memory.current")); err == nil {
		counters.MemoryBytes = profileNumber(strings.TrimSpace(string(value)))
	}
	if value, err := os.ReadFile(filepath.Join(group, "memory.max")); err == nil {
		counters.MemoryLimitBytes = profileNumber(strings.TrimSpace(string(value)))
	}
	if disk, err := os.ReadFile(filepath.Join(group, "io.stat")); err == nil {
		for _, token := range strings.Fields(string(disk)) {
			name, value, _ := strings.Cut(token, "=")
			switch name {
			case "rbytes":
				counters.DiskReadBytes += profileNumber(value)
			case "wbytes":
				counters.DiskWriteBytes += profileNumber(value)
			}
		}
	}
	counters.NetworkRxBytes, counters.NetworkTxBytes = profileNetworkTraffic(func(name string) bool {
		return name != "lo"
	})
	return counters, nil
}

func reportLeaseProfile(ctx context.Context, session string) error {
	client := localRuntimeClient()
	defer client.CloseIdleConnections()
	for sequence := 0; ctx.Err() == nil; sequence++ {
		counters, err := readLeaseProfileCounters()
		if err != nil {
			return err
		}
		captured := time.Now()
		report := leaseProfileReport{Session: session, Sequence: sequence}
		report.Sample.ObservedAtMs = captured.UnixMilli()
		report.Sample.profileCounters = counters
		next, err := sendLeaseProfile(ctx, client, report, captured)
		if err != nil {
			return err
		}
		if next.Stop {
			return nil
		}
		if next.IntervalSeconds <= 0 || next.IntervalSeconds > 60 {
			return errors.New("Runtime returned an invalid profile interval")
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(time.Duration(next.IntervalSeconds) * time.Second):
		}
	}
	return nil
}

type leaseProfileReceipt struct {
	Stop            bool `json:"stop"`
	IntervalSeconds int  `json:"intervalSeconds"`
}

func sendLeaseProfile(ctx context.Context, client *http.Client, report leaseProfileReport, captured time.Time) (leaseProfileReceipt, error) {
	var receipt leaseProfileReceipt
	report.SampleAgeMS = time.Since(captured).Milliseconds()
	message, err := json.Marshal(report)
	if err != nil {
		return receipt, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://runtime/profile", bytes.NewReader(message))
	if err != nil {
		return receipt, err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return receipt, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return receipt, errors.New("Runtime rejected the lease profile report")
	}
	return receipt, json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&receipt)
}
