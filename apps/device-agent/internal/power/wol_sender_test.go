package power

import (
	"context"
	"net"
	"testing"
)

func TestWolSenderDerivesOnlyAnExistingLocalSubnet(t *testing.T) {
	addr := &net.IPNet{IP: net.ParseIP("192.0.2.33"), Mask: net.CIDRMask(27, 32)}
	addresses := []net.Addr{addr}
	if got := localBroadcast(addr.IP, 27, addresses); got.String() != "192.0.2.63" {
		t.Fatal(got)
	}
	if localBroadcast(addr.IP, 24, addresses) != nil || localBroadcast(net.ParseIP("192.0.2.35"), 27, addresses) != nil {
		t.Fatal("reused a stale local binding")
	}
}

func TestWolSenderRejectsArbitraryPackets(t *testing.T) {
	for _, payload := range []string{
		`{"macAddress":"02:00:00:00:00:99","interfaceAddress":"192.0.2.33","prefix":27,"port":80}`,
		`{"macAddress":"02:00:00:00:00:99","interfaceAddress":"192.0.2.33","prefix":27,"broadcastAddress":"203.0.113.1"}`,
		`{"macAddress":"02:00:00:00:00:99","interfaceAddress":"192.0.2.33","prefix":31}`,
		`{"macAddress":"bad","interfaceAddress":"192.0.2.33","prefix":27}`,
		`{"macAddress":"02:00:00:00:00:99","interfaceAddress":"::1","prefix":27}`,
		`{"macAddress":"02:00:00:00:00:99","interfaceAddress":"192.0.2.33","prefix":27}{}`,
	} {
		if _, err := sendWakePacket(context.Background(), []byte(payload)); err == nil {
			t.Fatal(payload)
		}
	}
}
