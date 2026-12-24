package main

import (
	"context"
	"strings"
	"time"
)

type acRecoveryMode string

const (
	acUnknown   acRecoveryMode = ""
	acAlways    acRecoveryMode = "always"
	acLastState acRecoveryMode = "lastState"
	acOff       acRecoveryMode = "off"
)

// The two optional probes share an inventory cycle but not a failure mode.
// Run in parallel so Windows CIM queries don't add their two timeouts together.
func (inv *deviceInventory) collectPowerInventory(ctx context.Context) {
	results := make(chan acRecoveryMode, 1)
	go func() {
		probe, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		results <- nativeACRecovery(probe)
	}()
	inv.WolInterfaces = collectWolInterfaces(ctx)
	inv.ACRecovery = <-results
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

func firmwareACRecovery(rows []firmwareSetting, mode acRecoveryMode) acRecoveryMode {
	for _, row := range rows {
		if !isACSetting(row.Name) {
			continue
		}
		var value acRecoveryMode
		switch firmwareKey(row.Value) {
		case "on", "poweron", "alwayson", "s0":
			value = acAlways
		case "last", "laststate", "lastpowerstate", "previousstate", "previouspowerstate", "restorepreviousstate", "memorystate":
			value = acLastState
		case "off", "poweroff", "alwaysoff", "stayoff", "s5":
			value = acOff
		default:
			return acUnknown
		}
		if mode != acUnknown && mode != value {
			return acUnknown
		}
		mode = value
	}
	return mode
}
