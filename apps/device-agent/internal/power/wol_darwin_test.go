package power

import (
	"net"
	"testing"
)

func TestWompIsNotEvidenceOfS5Wake(t *testing.T) {
	cards := []net.Interface{{Name: "en0", Index: 3}, {Name: "en1", Index: 4}, {Name: "bridge0", Index: 6}}
	rows := macWol(cards, "Hardware Port: Ethernet\nDevice: en0\nHardware Port: Wi-Fi\nDevice: en1\nHardware Port: Thunderbolt Bridge\nDevice: bridge0\n", " sleep   0\n womp 1\n")
	if len(rows) != 2 || rows[3].Magic == nil || !*rows[3].Magic || rows[3].Shutdown != nil || !rows[4].Wireless || rows[4].Magic != nil {
		t.Fatal(rows)
	}
}
