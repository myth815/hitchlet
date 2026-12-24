package power

import (
	"context"
	"testing"
)

func TestDevicePowerRequests(t *testing.T) {
	for _, action := range []powerAction{powerShutdown, powerRestart} {
		got, err := decodeDevicePower([]byte(`{"action":"` + string(action) + `"}`))
		if err != nil || got.Action != action {
			t.Fatalf("power action = %+v, %v", got, err)
		}
	}
	for _, request := range []string{
		`{"action":"wake"}`, `{"action":"restart","command":"/bin/sh"}`,
		`{"action":"reboot"}`, `{"action":"shutdown"} {}`, `{}`,
	} {
		if _, err := decodeDevicePower([]byte(request)); err == nil {
			t.Errorf("unexpectedly accepted %s", request)
		}
	}
}

func TestPowerRechecksInteractiveUseAtCommit(t *testing.T) {
	for _, presence := range []string{"present", "absent", "unknown"} {
		for _, guard := range []bool{true, false} {
			sent := false
			request, err := decodeDevicePower([]byte(`{"action":"restart","requireVacant":true}`))
			if err != nil || !request.RequireVacant {
				t.Fatal("guard missing")
			}
			request.RequireVacant = guard
			err = executeDevicePower(context.Background(), request, func(context.Context) string { return presence }, func(context.Context, powerAction) error { sent = true; return nil })
			if sent != (!guard || presence == "absent") || sent != (err == nil) {
				t.Fatalf("presence %s guard %t sent %t", presence, guard, sent)
			}
		}
	}
}
