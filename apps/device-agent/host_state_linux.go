package main

import (
	"context"
	"os"
	"os/exec"
	"strings"
)

func systemBootID() string {
	b, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return string(b)
}

// Managers, greeters and background services are not interactive logins.
// Locked sessions still have their original class and seat or terminal.
func linuxSession(s string) string {
	props := map[string]string{}
	for _, line := range strings.Split(s, "\n") {
		k, v, ok := strings.Cut(line, "=")
		if ok {
			props[k] = v
		}
	}
	if props["State"] == "closing" {
		return "absent"
	}
	switch props["Class"] {
	case "greeter", "manager", "manager-early", "background", "background-light", "lock-screen":
		return "absent"
	case "user", "user-early", "user-light", "user-early-light":
		// logind may classify an sshd forwarding/exec channel as type tty
		// even when no terminal was allocated. Interactive PTYs also appear in who.
		if props["Type"] == "tty" && props["TTY"] == "" && props["Service"] == "sshd" {
			return "absent"
		}
		if props["Type"] == "tty" || props["TTY"] != "" || props["Type"] == "x11" || props["Type"] == "wayland" || props["Type"] == "mir" || props["Service"] == "xrdp-sesman" {
			return "present"
		}
		if props["Type"] == "unspecified" && props["Service"] == "sshd" {
			return "absent"
		}
	}
	return "unknown"
}

func interactivePresence(ctx context.Context) string {
	// Include PTYs even on sshd installations without a PAM logind session.
	who, err := exec.CommandContext(ctx, "/usr/bin/who").Output()
	if err == nil && len(strings.TrimSpace(string(who))) > 0 {
		return "present"
	}
	whoOK := err == nil
	list, err := exec.CommandContext(ctx, "/usr/bin/loginctl", "list-sessions", "--no-legend", "--no-pager").Output()
	if err != nil {
		return "unknown"
	}
	result := "absent"
	if !whoOK {
		result = "unknown"
	}
	for _, line := range strings.Split(string(list), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		out, err := exec.CommandContext(ctx, "/usr/bin/loginctl", "show-session", fields[0], "-p", "State", "-p", "Class", "-p", "TTY", "-p", "Type", "-p", "Service").Output()
		if err != nil {
			result = "unknown"
			continue
		}
		switch linuxSession(string(out)) {
		case "present":
			return "present"
		case "unknown":
			result = "unknown"
		}
	}
	return result
}
