package main

import "testing"

func TestMacPowerLossVersusPowerConnect(t *testing.T) {
	for data, expected := range map[string]acRecoveryMode{
		" autorestartatconnect 0\n autorestart          1\n womp 1": "lastState",
		"autorestartatconnect 1\nautorestart 1":                     "always",
		"autorestart 0":                                             "off",
		"autorestart 1":                                             "lastState",
		"autorestartatconnect 0":                                    "",
		"autorestartatconnect 3\nautorestart 1":                     "",
		"womp 1":                                                    "",
	} {
		if got := macACRecovery(data); got != expected {
			t.Errorf("%q got %q want %q", data, got, expected)
		}
	}
}
