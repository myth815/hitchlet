package main

import (
	"context"
	"encoding/json"
)

func dockerEndpoints() []dockerEndpoint {
	return []dockerEndpoint{
		{"npipe:////./pipe/docker_engine", "Docker"},
		{"npipe:////./pipe/dockerDesktopLinuxEngine", "Docker Desktop Linux"},
		{"npipe:////./pipe/dockerDesktopWindowsEngine", "Docker Desktop Windows"},
	}
}

func observeDockerEndpoint(ctx context.Context, endpoint dockerEndpoint) (observedDockerEngine, error) {
	response, err := deviceCommandOutput(ctx, "docker.exe", "--host", endpoint.address, "info", "--format", "{{json .}}")
	if err != nil {
		return observedDockerEngine{}, err
	}
	var info struct {
		ID            string
		ServerVersion string
	}
	if err := json.Unmarshal([]byte(response), &info); err != nil {
		return observedDockerEngine{}, err
	}
	return observedDockerEngine{NativeID: info.ID, Version: info.ServerVersion, Source: endpoint.source}, nil
}
