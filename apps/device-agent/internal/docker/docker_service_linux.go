package docker

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

func serveBoundListener(ctx context.Context, client devicechannel.Client, id, serviceID string, bind func(context.Context) net.Listener) {
	setup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	device, controller := net.Pipe()
	relayed := make(chan struct{})
	go func() {
		defer close(relayed)
		_ = client.Relay(ctx, setup, id, device)
	}()
	defer func() {
		_ = controller.Close()
		<-relayed
	}()

	listener := bind(setup)
	if listener != nil {
		defer listener.Close()
	}
	_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := json.NewEncoder(controller).Encode(map[string]bool{"ready": listener != nil}); err != nil || listener == nil {
		return
	}
	serving, stopServing := context.WithCancel(ctx)
	defer stopServing()
	go serveBoundConnections(serving, client, serviceID, listener)

	var release [1]byte
	if _, err := io.ReadFull(controller, release[:]); err != nil || release[0] != 0 {
		return
	}
	// The next operation may need the same address. Confirm release after the
	// native listener closes, while the original command stream still exists.
	_ = listener.Close()
	stopServing()
	_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_ = json.NewEncoder(controller).Encode(map[string]bool{"closed": true})
}

func serveBoundConnections(ctx context.Context, client devicechannel.Client, serviceID string, listener net.Listener) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		go func() {
			defer conn.Close()
			_ = client.RelayService(ctx, serviceID, conn)
		}()
	}
}
