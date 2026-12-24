package power

import (
	"context"
	"net"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
)

func collectWolInterfaces(parent context.Context) []host.WolInterface {
	cards, err := net.Interfaces()
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, 6*time.Second)
	defer cancel()
	candidates := nativeWol(ctx, cards)
	var rows []host.WolInterface
	for _, card := range cards {
		info, ok := candidates[card.Index]
		if !ok || card.Flags&(net.FlagUp|net.FlagBroadcast|net.FlagLoopback|net.FlagPointToPoint) != net.FlagUp|net.FlagBroadcast ||
			len(card.HardwareAddr) != 6 || card.HardwareAddr[0]&1 != 0 || card.HardwareAddr.String() == "00:00:00:00:00:00" {
			continue
		}
		if strings.TrimSpace(info.Name) == "" || !utf8.ValidString(info.Name) || len(info.Name) > 128 {
			info.Name = card.Name
		}
		if !utf8.ValidString(info.Name) || len(info.Name) > 128 {
			continue
		}
		info.MAC = card.HardwareAddr.String()
		addresses, _ := card.Addrs()
		for _, addr := range addresses {
			ip, ok := addr.(*net.IPNet)
			if !ok || ip.IP.To4() == nil || !ip.IP.IsGlobalUnicast() {
				continue
			}
			prefix, bits := ip.Mask.Size()
			if bits != 32 || prefix < 1 || prefix > 30 {
				continue
			}
			info.Address, info.Prefix = ip.IP.String(), prefix
			rows = append(rows, info)
		}
	}
	return rows
}
