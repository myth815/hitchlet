package power

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"time"
)

type miioRequest struct {
	InterfaceAddress string `json:"interfaceAddress"`
	Address          string `json:"address,omitempty"`
	Packet           []byte `json:"packet"`
}

type miioReply struct {
	Address string `json:"address"`
	Packet  []byte `json:"packet"`
}

func validMiio(packet []byte) bool {
	return len(packet) >= 32 && len(packet) <= 2048 && binary.BigEndian.Uint16(packet) == 0x2131 && int(binary.BigEndian.Uint16(packet[2:])) == len(packet)
}

// The agent relays a single miIO exchange. The Controller holds the token and
// authenticates the device. Only discovery hello packets may be broadcast.
func miioDestination(req miioRequest, addrs []net.Addr) (net.IP, error) {
	if !validMiio(req.Packet) {
		return nil, errors.New("invalid miIO packet")
	}
	source := net.ParseIP(req.InterfaceAddress).To4()
	for _, addr := range addrs {
		n, ok := addr.(*net.IPNet)
		if !ok || !n.IP.Equal(source) || !source.IsGlobalUnicast() {
			continue
		}
		ones, bits := n.Mask.Size()
		if bits != 32 || ones < 1 || ones > 30 {
			continue
		}
		broadcast := localBroadcast(source, ones, addrs)
		if req.Address == "" && len(req.Packet) == 32 {
			return broadcast, nil
		}
		dest := net.ParseIP(req.Address).To4()
		if dest.IsGlobalUnicast() && n.Contains(dest) && !dest.Equal(broadcast) && !dest.Equal(n.IP.Mask(n.Mask)) {
			return dest, nil
		}
	}
	return nil, errors.New("unavailable miIO route")
}

func exchangeMiio(ctx context.Context, data []byte) (any, error) {
	var req miioRequest
	if err := decodeDeviceRequest(data, &req); err != nil {
		return nil, err
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	dest, err := miioDestination(req, addrs)
	if err != nil {
		return nil, err
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP(req.InterfaceAddress)})
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if err = conn.SetDeadline(time.Now().Add(1200 * time.Millisecond)); err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	if _, err = conn.WriteToUDP(req.Packet, &net.UDPAddr{IP: dest, Port: 54321}); err != nil {
		return nil, err
	}
	replies := []miioReply{}
	for len(replies) < 64 {
		buf := make([]byte, 2049)
		n, from, err := conn.ReadFromUDP(buf)
		if err != nil {
			if e, ok := err.(net.Error); ok && e.Timeout() {
				break
			}
			return nil, err
		}
		if from.Port != 54321 || !validMiio(buf[:n]) || (req.Address != "" && !from.IP.Equal(dest)) {
			continue
		}
		replies = append(replies, miioReply{from.IP.String(), buf[:n]})
		if req.Address != "" {
			break
		}
	}
	return replies, nil
}
