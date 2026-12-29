package docker

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

type registryCommand struct {
	dockerChannelCommand
	ServiceID string `json:"serviceId"`
	Address   string `json:"address"`
}

// The existing command stream owns the listener. A lost reply or closed
// session releases the listener without a separate cleanup command.
func openDockerRegistry(ctx context.Context, client devicechannel.Client, command registryCommand) {
	setup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	device, controller := net.Pipe()
	relayed := make(chan struct{})
	go func() {
		defer close(relayed)
		_ = client.Relay(ctx, setup, command.ID, device)
	}()
	defer func() {
		_ = controller.Close()
		<-relayed
	}()

	listener := registryListener(setup, command)
	if listener != nil {
		defer listener.Close()
	}
	_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := json.NewEncoder(controller).Encode(map[string]bool{"ready": listener != nil}); err != nil || listener == nil {
		return
	}
	serving, stopServing := context.WithCancel(ctx)
	defer stopServing()
	go serveDockerRegistry(serving, client, command.ServiceID, listener)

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

func registryListener(ctx context.Context, command registryCommand) net.Listener {
	address, err := netip.ParseAddrPort(command.Address)
	if err != nil || !address.Addr().Is4() || !address.Addr().IsLoopback() || address.Port() == 0 ||
		!relayID.MatchString(command.ServiceID) || command.EngineID == "" {
		return nil
	}
	endpoint, observed := findCurrentDocker(ctx, command.EngineID)
	if endpoint != systemDockerSocket || observed.OSType != "linux" {
		return nil
	}
	listener, _ := (&net.ListenConfig{}).Listen(ctx, "tcp4", address.String())
	return listener
}

func serveDockerRegistry(ctx context.Context, client devicechannel.Client, serviceID string, listener net.Listener) {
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
