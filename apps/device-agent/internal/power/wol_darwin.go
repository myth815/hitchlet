package power

import (
	"context"
	"net"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func nativeWol(ctx context.Context, cards []net.Interface) map[int]host.WolInterface {
	ports, _ := service.CommandOutput(ctx, "/usr/sbin/networksetup", "-listallhardwareports")
	settings, _ := service.CommandOutput(ctx, "/usr/bin/pmset", "-g")
	return macWol(cards, ports, settings)
}

func macWol(cards []net.Interface, ports, settings string) map[int]host.WolInterface {
	out := map[int]host.WolInterface{}
	var magic *bool
	for _, line := range strings.Split(settings, "\n") {
		f := strings.Fields(line)
		if len(f) >= 2 && f[0] == "womp" && (f[1] == "0" || f[1] == "1") {
			v := f[1] == "1"
			magic = &v
		}
	}
	name := ""
	for _, line := range strings.Split(ports, "\n") {
		if strings.HasPrefix(line, "Hardware Port: ") {
			name = strings.TrimPrefix(line, "Hardware Port: ")
		}
		if !strings.HasPrefix(line, "Device: en") {
			continue
		}
		for _, card := range cards {
			if card.Name != strings.TrimPrefix(line, "Device: ") {
				continue
			}
			wifi := name == "Wi-Fi" || name == "AirPort"
			info := host.WolInterface{Name: name + " (" + card.Name + ")", Wireless: wifi}
			if !wifi {
				info.Magic = magic
			} // womp reports Ethernet wake from sleep, not S5
			out[card.Index] = info
		}
	}
	return out
}
