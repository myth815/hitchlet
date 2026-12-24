package power

import (
	"context"
	"net"
	"os"
	"unsafe"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"golang.org/x/sys/unix"
)

func nativeWol(_ context.Context, cards []net.Interface) map[int]host.WolInterface {
	out := map[int]host.WolInterface{}
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
	if err == nil {
		defer unix.Close(fd)
	}
	for _, card := range cards {
		base := "/sys/class/net/" + card.Name
		if _, err := os.Stat(base + "/device"); err != nil {
			continue
		} // excludes bridges, veth and tunnels
		_, wifi := os.Stat(base + "/wireless")
		out[card.Index] = host.WolInterface{Name: card.Name, Wireless: wifi == nil, Magic: linuxMagicPacket(fd, card.Name)}
	}
	return out
}

// ETHTOOL_GWOL is a read-only ioctl. The kernel fills ethtool_wolinfo
// through ifr_data; only the WAKE_MAGIC bit leaves this process.
func linuxMagicPacket(fd int, name string) *bool {
	if fd < 0 || len(name) >= unix.IFNAMSIZ {
		return nil
	}
	type wolInfo struct {
		Command, Supported, Enabled uint32
		SecureOn                    [6]byte
	}
	data := wolInfo{Command: unix.ETHTOOL_GWOL}
	req := struct {
		Name    [unix.IFNAMSIZ]byte
		Data    *wolInfo
		Padding [16]byte
	}{Data: &data}
	copy(req.Name[:], name)
	_, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), unix.SIOCETHTOOL, uintptr(unsafe.Pointer(&req)))
	if errno != 0 {
		return nil
	}
	const wakeMagic = 1 << 5
	enabled := data.Supported&wakeMagic != 0 && data.Enabled&wakeMagic != 0
	return &enabled
}
