package main

import (
	"context"
	"strings"
	"time"
)

// Send only aggregate evidence. Neither user names nor session handles leave the OS.
type hostState struct {
	BootID   string `json:"bootId,omitempty"`
	Presence string `json:"presence"`
}

func observeHost(ctx context.Context) hostState {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	id := strings.ToLower(strings.TrimSpace(systemBootID()))
	if !relayID.MatchString(id) {
		id = ""
	}
	return hostState{id, interactivePresence(ctx)}
}
