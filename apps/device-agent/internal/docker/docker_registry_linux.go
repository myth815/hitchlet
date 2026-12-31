package docker

import (
	"context"
	"net"
	"net/netip"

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
	serveBoundListener(ctx, client, command.ID, command.ServiceID, func(setup context.Context) net.Listener {
		return registryListener(setup, command)
	})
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
