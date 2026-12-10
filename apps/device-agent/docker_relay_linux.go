package main

import (
	"context"
	"net"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

// Docker is accessed over its local UNIX socket. The Controller chooses the
// API operation and continues to attest resource ownership in the lease ledger.
func openDockerRelay(ctx context.Context, client devicechannel.Client, command dockerChannelCommand) {
	if !relayID.MatchString(command.ID) || command.EngineID == "" {
		return
	}
	setup, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	address, _ := findCurrentDocker(setup, command.EngineID)
	if address == "" {
		return
	}
	var dialer net.Dialer
	local, err := dialer.DialContext(setup, "unix", address)
	if err != nil {
		return
	}
	_ = client.Relay(ctx, setup, dockerStreamPath(command.ID), local)
}

func findCurrentDocker(ctx context.Context, engineID string) (string, localDockerInfo) {
	for _, endpoint := range dockerEndpoints() {
		probe, stop := context.WithTimeout(ctx, time.Second)
		info, err := readLocalDockerInfo(probe, endpoint.address)
		stop()
		if err == nil && info.ID == engineID {
			return endpoint.address, info
		}
	}
	return "", localDockerInfo{}
}
