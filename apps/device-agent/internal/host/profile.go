package host

import (
	"encoding/json"
	"errors"
	"io"
)

type ProfileCounters struct {
	CPUUsageMicros   uint64 `json:"cpuUsageMicros,omitempty"`
	MemoryLimitBytes uint64 `json:"memoryLimitBytes,omitempty"`
	MemoryBytes      uint64 `json:"memoryBytes,omitempty"`
	DiskReadBytes    uint64 `json:"diskReadBytes,omitempty"`
	DiskWriteBytes   uint64 `json:"diskWriteBytes,omitempty"`
	NetworkRxBytes   uint64 `json:"networkRxBytes,omitempty"`
	NetworkTxBytes   uint64 `json:"networkTxBytes,omitempty"`
}

type DeviceProfileSample struct {
	Revision int             `json:"revision"`
	BootID   string          `json:"bootId"`
	UptimeMS uint64          `json:"uptimeMs"`
	Metrics  ProfileCounters `json:"metrics"`
}

func ProfileCommand(out io.Writer, args []string) error {
	if len(args) != 1 || args[0] != "--once" {
		return errors.New("usage: hitchlet profile --once")
	}
	sample := SampleDeviceProfile(1)
	if sample == nil {
		return errors.New("host counters unavailable")
	}
	return json.NewEncoder(out).Encode(sample.Metrics)
}
