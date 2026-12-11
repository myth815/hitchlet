package main

import "testing"

func TestInteractiveSessionClass(t *testing.T) {
	for s, want := range map[string]string{
		"Class=user\nService=sshd\nTTY=\nType=tty":               "absent",
		"Class=user\nService=sshd\nTTY=pts/2\nType=tty":          "present",
		"Class=user\nState=online\nType=wayland\nLockedHint=yes": "present",
		"Class=user\nService=xrdp-sesman\nState=online":          "present",
		"Class=background\nType=tty":                             "absent",
		"Class=user\nType=tty\nState=closing":                    "absent",
		"Class=user\nType=unspecified\nService=sshd":             "absent",
		"": "unknown",
	} {
		if got := linuxSession(s); got != want {
			t.Errorf("%q got %q, want %q", s, got, want)
		}
	}
}
