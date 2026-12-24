package power

import (
	"bytes"
	"context"
	"errors"
	"net"
	"time"
)

const deviceWolCommand = "device.wol"

type wolRequest struct {
	MAC              string `json:"macAddress"`
	InterfaceAddress string `json:"interfaceAddress"`
	Prefix           int    `json:"prefix"`
}

type wolReceipt struct {
	State string `json:"state"`
}

// Sending a magic packet does not require the sender's NIC to support waking.
// Only use the still-present address selected from the authenticated inventory.
func localBroadcast(source net.IP, prefix int, addresses []net.Addr) net.IP {
	for _, a := range addresses {
		n, ok := a.(*net.IPNet)
		if !ok || !n.IP.Equal(source) {
			continue
		}
		ones, bits := n.Mask.Size()
		if ones != prefix || bits != 32 {
			continue
		}
		dest := make(net.IP, net.IPv4len)
		for i, b := range source.To4() {
			dest[i] = b | ^n.Mask[i]
		}
		return dest
	}
	return nil
}

func sendWakePacket(ctx context.Context, data []byte) (any, error) {
	var req wolRequest
	if err := decodeDeviceRequest(data, &req); err != nil {
		return nil, err
	}
	mac, err := net.ParseMAC(req.MAC)
	source := net.ParseIP(req.InterfaceAddress).To4()
	if err != nil || len(mac) != 6 || !source.IsGlobalUnicast() || req.Prefix < 1 || req.Prefix > 30 {
		return nil, errors.New("invalid WOL route")
	}
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		return wolReceipt{"unavailable"}, nil
	}
	broadcast := localBroadcast(source, req.Prefix, addresses)
	if broadcast == nil {
		return wolReceipt{"unavailable"}, nil
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: source})
	if err != nil {
		return wolReceipt{"unavailable"}, nil
	}
	defer conn.Close()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := conn.SetWriteDeadline(time.Now().Add(2 * time.Second)); err != nil {
		return nil, err
	}
	packet := append(bytes.Repeat([]byte{0xff}, 6), bytes.Repeat(mac, 16)...)
	if _, err := conn.WriteToUDP(packet, &net.UDPAddr{IP: broadcast, Port: 9}); err != nil {
		return nil, err
	}
	return wolReceipt{"sent"}, nil
}
