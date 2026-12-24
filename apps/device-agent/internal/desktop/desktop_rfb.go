package desktop

import (
	"context"
	"errors"
	"io"
	"net"
	"time"
)

func readDesktopRFB(ctx context.Context, address string, authMode byte, verify func(io.ReadWriter) error) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	dialer := net.Dialer{}
	conn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return err
	}
	var banner [12]byte
	if _, err := io.ReadFull(conn, banner[:]); err != nil {
		return err
	}
	switch string(banner[:]) {
	case "RFB 003.007\n", "RFB 003.008\n":
	case "RFB 003.889\n":
		copy(banner[:], "RFB 003.008\n")
	default:
		return errors.New("unexpected VNC protocol")
	}
	if _, err := conn.Write(banner[:]); err != nil {
		return err
	}
	var count [1]byte
	if _, err := io.ReadFull(conn, count[:]); err != nil {
		return err
	}
	options := make([]byte, count[0])
	if _, err := io.ReadFull(conn, options); err != nil {
		return err
	}
	for _, mode := range options {
		if mode != authMode {
			continue
		}
		if verify == nil {
			return nil
		}
		if _, err := conn.Write([]byte{mode}); err != nil {
			return err
		}
		return verify(conn)
	}
	return errors.New("VNC server does not offer the expected authentication")
}
