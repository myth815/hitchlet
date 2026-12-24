//go:build linux || darwin

package docker

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
)

func dockerEndpoints() []dockerEndpoint {
	candidates := []dockerEndpoint{{"/var/run/docker.sock", "Docker"}}
	var patterns []dockerEndpoint
	if runtime.GOOS == "linux" {
		patterns = []dockerEndpoint{
			{"/run/user/*/docker.sock", "Docker Rootless"},
			{"/home/*/.docker/desktop/docker.sock", "Docker Desktop"},
		}
	} else {
		patterns = []dockerEndpoint{
			{"/Users/*/.docker/run/docker.sock", "Docker Desktop"},
			{"/Users/*/.orbstack/run/docker.sock", "OrbStack"},
			{"/Users/*/.colima/*/docker.sock", "Colima"},
		}
	}
	for _, pattern := range patterns {
		paths, _ := filepath.Glob(pattern.address)
		for _, path := range paths {
			candidates = append(candidates, dockerEndpoint{path, pattern.source})
		}
	}
	var endpoints []dockerEndpoint
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate.address); err == nil && info.Mode()&os.ModeSocket != 0 {
			endpoints = append(endpoints, candidate)
		}
		if len(endpoints) == 32 {
			break
		}
	}
	return endpoints
}

func observeDockerEndpoint(ctx context.Context, endpoint dockerEndpoint) (host.DockerEngine, error) {
	info, err := readLocalDockerInfo(ctx, endpoint.address)
	if err != nil {
		return host.DockerEngine{}, err
	}
	pkg, _, _ := dockerSystemPackage(ctx, endpoint.address)
	return host.DockerEngine{
		NativeID: strings.TrimSpace(info.ID), Version: strings.TrimSpace(info.ServerVersion),
		ContainerOS: dockerContainerOS(info.OSType), Source: endpoint.source, SystemPackage: pkg != "",
	}, nil
}

func dialLocalDocker(ctx context.Context, address string) (net.Conn, error) {
	var dialer net.Dialer
	return dialer.DialContext(ctx, "unix", address)
}
