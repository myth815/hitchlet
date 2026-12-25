package host

import (
	"context"
	"crypto/sha256"
	"fmt"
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

// Encode a native boot timestamp as the UUID carried by host and profile reports.
func bootIdentityFromTime(bootedAt string) string {
	if bootedAt == "" {
		return ""
	}
	id := sha256.Sum256([]byte(bootedAt))
	id[6] = (id[6] & 0x0f) | 0x80
	id[8] = (id[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:16])
}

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
