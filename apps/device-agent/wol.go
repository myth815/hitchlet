package main

import (
	"context"
	"net"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

// A row describes one IPv4 subnet. A single physical NIC can have several.
// Missing driver evidence stays unknown; local OS settings are never changed.
type wolInterface struct {
	Name        string `json:"name"`
	MAC         string `json:"macAddress"`
	Address     string `json:"address"`
	Prefix      int    `json:"prefix"`
	ControlPath bool   `json:"controlPath,omitempty"`
	Wireless    bool   `json:"wireless,omitempty"`
	Magic       *bool  `json:"magic,omitempty"`
	Shutdown    *bool  `json:"shutdown,omitempty"`
}

func collectWolInterfaces(parent context.Context) []wolInterface {
	cards, err := net.Interfaces()
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, 6*time.Second)
	defer cancel()
	candidates := nativeWol(ctx, cards)
	var rows []wolInterface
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

func (inv *deviceInventory) markControlPath(ip net.IP) {
	rows := inv.WolInterfaces
	for i := range rows {
		rows[i].ControlPath = ip.Equal(net.ParseIP(rows[i].Address))
	}
	// Keep the connected interface in the bounded registration frame.
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].ControlPath && !rows[j].ControlPath })
	if len(rows) > 16 {
		inv.WolInterfaces = rows[:16]
	}
}
