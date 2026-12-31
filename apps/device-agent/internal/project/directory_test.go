package project

import (
	"context"
	"encoding/json"
	"net/netip"
	"strings"
	"testing"
)

func TestObservation(t *testing.T) {
	zone := "n-" + strings.Repeat("b", 32) + ".projects.internal"
	p := publication{Hostname: "w-" + strings.Repeat("a", 32) + "." + zone, Aliases: []string{"web"}, PublicKey: "key", Address: "100.91.4.2"}
	for _, test := range []string{"ok", "legacy", "pending", "pending-local", "idle", "wrong-peer", "wrong-domain", "invalid-alias", "address-changed", "alias-missing"} {
		t.Run(test, func(t *testing.T) {
			var status localStatus
			stamp := `,"lastWireguardHandshake":"2026-12-31T02:11:46.460971Z"`
			switch test {
			case "legacy":
				stamp = ""
			case "pending":
				stamp = `,"lastWireguardHandshake":"0001-01-01T00:00:00Z"`
			case "pending-local":
				stamp = `,"lastWireguardHandshake":"0001-01-01T08:05:43+08:05"`
			}
			if err := json.Unmarshal([]byte(`{"peers":{"details":[{"netbirdIp":"100.91.4.2/16","publicKey":"key","status":"Connected"`+stamp+`}]}}`), &status); err != nil {
				t.Fatal(err)
			}
			next := p
			switch test {
			case "idle":
				status.Peers.Details[0].Status = "Idle"
			case "wrong-peer":
				next.PublicKey = "old"
			case "wrong-domain":
				next.Hostname = "external.example"
			case "invalid-alias":
				next.Aliases = []string{"web.invalid"}
			}
			var names []string
			ok := next.observed(context.Background(), status, func(_ context.Context, family, name string) ([]netip.Addr, error) {
				if family != "ip4" {
					t.Fatal(family)
				}
				names = append(names, name)
				ip := netip.MustParseAddr(p.Address)
				if test == "address-changed" {
					ip = ip.Next()
				}
				if test == "alias-missing" && strings.HasPrefix(name, "web.") {
					return nil, nil
				}
				return []netip.Addr{ip}, nil
			})
			if ok != (test == "ok" || test == "legacy") {
				t.Fatal(test, names)
			}
			switch test {
			case "ok", "legacy":
				if len(names) != 2 || names[0] != p.Hostname+"." || names[1] != "web."+zone+"." {
					t.Fatal(names)
				}
			case "address-changed", "alias-missing":
			default:
				if len(names) != 0 {
					t.Fatal(names)
				}
			}
		})
	}
}
