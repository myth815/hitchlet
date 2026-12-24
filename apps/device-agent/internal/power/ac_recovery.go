package power

import (
	"context"
	"strings"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
)

// CollectInventory probes native AC recovery and WOL interfaces for host inventory.
// The two optional probes share an inventory cycle but not a failure mode.
// Run in parallel so Windows CIM queries don't add their two timeouts together.
func CollectInventory(ctx context.Context) (host.ACRecoveryMode, []host.WolInterface) {
	results := make(chan host.ACRecoveryMode, 1)
	go func() {
		probe, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		results <- nativeACRecovery(probe)
	}()
	interfaces := collectWolInterfaces(ctx)
	return <-results, interfaces
}

// Match complete names and named values only. Raw firmware numbers vary by
// provider and OS crash recovery / wake timers are unrelated to AC restoration.
type firmwareSetting struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

var firmwareSeparators = strings.NewReplacer(" ", "", "_", "", "-", "")

func firmwareKey(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	return firmwareSeparators.Replace(s)
}

func isACSetting(name string) bool {
	switch firmwareKey(name) {
	case "acpwrrcvry", "acrecovery", "acpowerrecovery", "restoreacpowerloss",
		"restoreonacpowerloss", "afterpowerloss", "afterpowerfailure", "acback",
		"stateafterg3", "afteracpowerloss", "poweronafterpowerfail":
		return true
	}
	return false
}

func firmwareACRecovery(rows []firmwareSetting, mode host.ACRecoveryMode) host.ACRecoveryMode {
	for _, row := range rows {
		if !isACSetting(row.Name) {
			continue
		}
		var value host.ACRecoveryMode
		switch firmwareKey(row.Value) {
		case "on", "poweron", "alwayson", "s0":
			value = host.ACRecoveryAlways
		case "last", "laststate", "lastpowerstate", "previousstate", "previouspowerstate", "restorepreviousstate", "memorystate":
			value = host.ACRecoveryLastState
		case "off", "poweroff", "alwaysoff", "stayoff", "s5":
			value = host.ACRecoveryOff
		default:
			return host.ACRecoveryUnknown
		}
		if mode != host.ACRecoveryUnknown && mode != value {
			return host.ACRecoveryUnknown
		}
		mode = value
	}
	return mode
}
