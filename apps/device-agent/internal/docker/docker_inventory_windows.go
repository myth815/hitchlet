package docker

import (
	"context"
	"net"
	"strings"

	"github.com/Microsoft/go-winio"
	"github.com/hitchlet/hitchlet/device-agent/internal/host"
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

func observeDockerEndpoint(ctx context.Context, endpoint dockerEndpoint) (host.DockerEngine, error) {
	info, err := readLocalDockerInfo(ctx, endpoint.address)
	if err != nil {
		return host.DockerEngine{}, err
	}
	return host.DockerEngine{
		NativeID: strings.TrimSpace(info.ID), Version: strings.TrimSpace(info.ServerVersion),
		ContainerOS: dockerContainerOS(info.OSType), Source: endpoint.source,
	}, nil
}
