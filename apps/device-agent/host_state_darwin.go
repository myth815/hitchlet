package main

import (
	"context"
	"golang.org/x/sys/unix"
	"os/exec"
	"strings"
)

func systemBootID() string {
	id, _ := unix.Sysctl("kern.bootsessionuuid")
	return id
}

func interactivePresence(ctx context.Context) string {
	out, err := exec.CommandContext(ctx, "/usr/bin/who").Output()
	if err != nil {
		return "unknown"
	}
	if strings.TrimSpace(string(out)) != "" {
		return "present"
	}
	return "absent"
}
