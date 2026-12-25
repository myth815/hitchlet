package host

import (
	"bytes"
	"encoding/json"
	"runtime"
	"testing"
)

func TestProfileCommandUsage(t *testing.T) {
	for _, args := range [][]string{nil, {}, {"--help"}, {"--once", "extra"}, {"once"}} {
		var out bytes.Buffer
		err := ProfileCommand(&out, args)
		if err == nil || err.Error() != "usage: hitchlet profile --once" {
			t.Fatalf("args %v: got %v", args, err)
		}
		if out.Len() != 0 {
			t.Fatalf("args %v: unexpected output %q", args, out.String())
		}
	}
}

func TestProfileCommandOnceOutput(t *testing.T) {
	sample := SampleDeviceProfile(1)
	var out bytes.Buffer
	err := ProfileCommand(&out, []string{"--once"})
	if sample == nil {
		if runtime.GOOS == "windows" {
			t.Fatal("standalone Windows profile must collect the boot identity without a device hello")
		}
		if err == nil || err.Error() != "host counters unavailable" {
			t.Fatalf("unavailable counters: got %v", err)
		}
		if out.Len() != 0 {
			t.Fatalf("unexpected output %q", out.String())
		}
		return
	}
	if sample.Revision != 1 {
		t.Fatalf("unexpected revision %d", sample.Revision)
	}
	if err != nil {
		t.Fatal(err)
	}
	if out.Len() == 0 || out.Bytes()[out.Len()-1] != '\n' {
		t.Fatalf("unexpected encoded metrics %q", out.String())
	}
	var counters map[string]uint64
	if err := json.Unmarshal(out.Bytes(), &counters); err != nil {
		t.Fatal(err)
	}
	allowed := map[string]bool{
		"cpuUsageMicros": true, "memoryLimitBytes": true, "memoryBytes": true,
		"diskReadBytes": true, "diskWriteBytes": true, "networkRxBytes": true, "networkTxBytes": true,
	}
	for name := range counters {
		if !allowed[name] {
			t.Fatalf("unexpected metric %q", name)
		}
	}
}

func TestProfileJSONSchema(t *testing.T) {
	sample := DeviceProfileSample{
		Revision: 2, BootID: "00000000-0000-0000-0000-000000000000", UptimeMS: 1234,
		Metrics: ProfileCounters{
			CPUUsageMicros: 1, MemoryLimitBytes: 2, MemoryBytes: 3,
			DiskReadBytes: 4, DiskWriteBytes: 5, NetworkRxBytes: 6, NetworkTxBytes: 7,
		},
	}
	data, err := json.Marshal(sample)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"revision", "bootId", "uptimeMs", "metrics"} {
		if _, ok := fields[field]; !ok {
			t.Fatalf("missing field %q in %s", field, data)
		}
	}
}
