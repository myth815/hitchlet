package project

import (
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

// A directory observation is read-only. Only the Controller can issue it over
// the enrolled session. No business socket or HTTP request is made here.
type publication struct {
	Hostname  string   `json:"hostname"`
	Aliases   []string `json:"aliases"`
	Address   string   `json:"address"`
	PublicKey string   `json:"publicKey"`
}

type localStatus struct {
	Peers struct {
		Details []struct {
			IP        string     `json:"netbirdIp"`
			Key       string     `json:"publicKey"`
			Status    string     `json:"status"`
			Handshake *time.Time `json:"lastWireguardHandshake"`
		} `json:"details"`
	} `json:"peers"`
}

var memberName = regexp.MustCompile(`^w-[0-9a-f]{32}\.n-[0-9a-f]{32}\.([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
var aliasName = regexp.MustCompile(`^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`)

func (p publication) observed(ctx context.Context, status localStatus, lookup func(context.Context, string, string) ([]netip.Addr, error)) bool {
	want, err := netip.ParseAddr(p.Address)
	if err != nil || !want.Is4() || p.PublicKey == "" || len(p.Aliases) > 32 || len(p.Hostname) > 253 || !memberName.MatchString(p.Hostname) {
		return false
	}
	found := false
	for _, peer := range status.Peers.Details {
		ip, _, _ := strings.Cut(peer.IP, "/")
		if ip == p.Address && peer.Key == p.PublicKey && peer.Status == "Connected" {
			// NetBird can connect the relay before WireGuard has a session.
			// Its zero timestamp can include a historical local offset. Older
			// clients omit the field. A real handshake has no age requirement.
			found = peer.Handshake == nil || peer.Handshake.Year() > 1
			break
		}
	}
	if !found {
		return false
	}
	_, zone, _ := strings.Cut(p.Hostname, ".")
	names := []string{p.Hostname}
	for _, alias := range p.Aliases {
		if !aliasName.MatchString(alias) || strings.HasPrefix(alias, "w-") {
			return false
		}
		names = append(names, alias+"."+zone)
	}
	// Query only published names on the device, after the exact peer is known.
	// A search-domain match, stale answer or accidental wildcard is not evidence.
	for _, name := range names {
		addresses, err := lookup(ctx, "ip4", name+".")
		if err != nil || len(addresses) != 1 || addresses[0] != want {
			return false
		}
	}
	return true
}

func Register(client devicechannel.Client, commands map[string]devicechannel.CommandHandler) {
	if runtime.GOOS != "linux" {
		return
	}
	binary, err := exec.LookPath("netbird")
	if err != nil {
		return
	}
	commands["project.directory"] = func(ctx context.Context, raw json.RawMessage) error {
		var command struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &command); err != nil {
			return err
		}
		go func() {
			observation, cancel := context.WithTimeout(ctx, 4*time.Second)
			defer cancel()
			_ = client.Respond(observation, command.ID, 8192, func(data []byte) (any, error) {
				var p publication
				if err := json.Unmarshal(data, &p); err != nil {
					return nil, err
				}
				out, err := exec.CommandContext(observation, binary, "status", "--json").Output()
				var status localStatus
				ok := err == nil && json.Unmarshal(out, &status) == nil && p.observed(observation, status, net.DefaultResolver.LookupNetIP)
				return map[string]bool{"observed": ok}, nil
			})
		}()
		return nil
	}
}
