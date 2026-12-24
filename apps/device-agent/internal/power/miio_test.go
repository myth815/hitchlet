package power

import (
	"net"
	"testing"
)

func TestMiioRoutes(t *testing.T) {
	a := []net.Addr{&net.IPNet{IP: net.IPv4(192, 0, 2, 7), Mask: net.CIDRMask(24, 32)}}
	req := miioRequest{InterfaceAddress: "192.0.2.7", Packet: append([]byte{0x21, 0x31, 0, 32}, make([]byte, 28)...)}
	if d, e := miioDestination(req, a); e != nil || d.String() != "192.0.2.255" {
		t.Fatal(d, e)
	}
	req.Packet = append(req.Packet, make([]byte, 16)...)
	req.Packet[3] = 48
	for _, addr := range []string{"", "192.0.2.255", "192.0.3.2", "invalid"} {
		req.Address = addr
		if _, e := miioDestination(req, a); e == nil {
			t.Fatal(addr)
		}
	}
	req.Address = "192.0.2.4"
	if _, e := miioDestination(req, a); e != nil {
		t.Fatal(e)
	}
	req.Packet[0] = 1
	if _, e := miioDestination(req, a); e == nil {
		t.Fatal("bad header")
	}
}
