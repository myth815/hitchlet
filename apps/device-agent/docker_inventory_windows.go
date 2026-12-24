package main

import (
	"context"
	"net"
	"strings"

	"github.com/Microsoft/go-winio"
)

const systemDockerPipe = `\\.\pipe\docker_engine`

func dockerEndpoints() []dockerEndpoint {
	return []dockerEndpoint{
		{systemDockerPipe, "Docker"},
		{`\\.\pipe\dockerDesktopLinuxEngine`, "Docker Desktop Linux"},
		{`\\.\pipe\dockerDesktopWindowsEngine`, "Docker Desktop Windows"},
	}
}

func dialLocalDocker(ctx context.Context, address string) (net.Conn, error) {
	return winio.DialPipeContext(ctx, address)
}

func observeDockerEndpoint(ctx context.Context, endpoint dockerEndpoint) (observedDockerEngine, error) {
	info, err := readLocalDockerInfo(ctx, endpoint.address)
	if err != nil {
		return observedDockerEngine{}, err
	}
	return observedDockerEngine{
		NativeID: strings.TrimSpace(info.ID), Version: strings.TrimSpace(info.ServerVersion),
		ContainerOS: dockerContainerOS(info.OSType), Source: endpoint.source,
	}, nil
}
