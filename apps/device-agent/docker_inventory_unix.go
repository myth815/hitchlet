//go:build linux || darwin

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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

type localDockerInfo struct {
	ID            string
	ServerVersion string
	DockerRootDir string
}

func observeDockerEndpoint(ctx context.Context, endpoint dockerEndpoint) (observedDockerEngine, error) {
	info, err := readLocalDockerInfo(ctx, endpoint.address)
	if err != nil {
		return observedDockerEngine{}, err
	}
	pkg, _, _ := dockerSystemPackage(ctx, endpoint.address)
	return observedDockerEngine{
		NativeID: strings.TrimSpace(info.ID), Version: strings.TrimSpace(info.ServerVersion),
		Source: endpoint.source, SystemPackage: pkg != "",
	}, nil
}

func readLocalDockerInfo(ctx context.Context, address string) (localDockerInfo, error) {
	var info localDockerInfo
	dialer := net.Dialer{}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", address)
		},
	}
	defer transport.CloseIdleConnections()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/info", nil)
	if err != nil {
		return info, err
	}
	response, err := transport.RoundTrip(request)
	if err != nil {
		return info, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return info, fmt.Errorf("Docker inventory returned HTTP %d", response.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1024*1024)).Decode(&info); err != nil {
		return info, err
	}
	return info, nil
}
