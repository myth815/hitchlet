package host

import (
	"context"
	"regexp"
	"strings"
	"time"
)

// Send only aggregate evidence. Neither user names nor session handles leave the OS.
type HostState struct {
	BootID   string `json:"bootId,omitempty"`
	Presence string `json:"presence"`
}

var bootIDPattern = regexp.MustCompile(`^[a-f0-9-]{36}$`)

func ObserveHost(ctx context.Context) HostState {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	id := strings.ToLower(strings.TrimSpace(systemBootID()))
	if !bootIDPattern.MatchString(id) {
		id = ""
	}
	return HostState{BootID: id, Presence: interactivePresence(ctx)}
}

// InteractivePresence reports whether an interactive OS session is present.
func InteractivePresence(ctx context.Context) string {
	return interactivePresence(ctx)
}
