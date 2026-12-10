package main

import (
	"context"
	"slices"
	"strings"
	"time"
)

type observedDockerEngine struct {
	NativeID string `json:"nativeId"`
	Version  string `json:"version"`
	Source   string `json:"source"`
}

type dockerEndpoint struct {
	address string
	source  string
}

func observeDockerEngines(ctx context.Context) []observedDockerEngine {
	endpoints := dockerEndpoints()
	if len(endpoints) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	observations := make(chan observedDockerEngine, len(endpoints))
	for _, endpoint := range endpoints {
		go func() {
			engine, _ := observeDockerEndpoint(ctx, endpoint)
			observations <- engine
		}()
	}
	engines := make(map[string]observedDockerEngine)
	for range endpoints {
		select {
		case result := <-observations:
			if result.NativeID == "" || len(result.NativeID) > 128 || result.Version == "" || len(result.Version) > 80 {
				continue
			}
			current, found := engines[result.NativeID]
			if !found || current.Source == "Docker" {
				engines[result.NativeID] = result
			}
		case <-ctx.Done():
			return orderedDockerEngines(engines)
		}
	}
	return orderedDockerEngines(engines)
}

func orderedDockerEngines(engines map[string]observedDockerEngine) []observedDockerEngine {
	result := make([]observedDockerEngine, 0, len(engines))
	for _, record := range engines {
		result = append(result, record)
	}
	slices.SortFunc(result, func(a, b observedDockerEngine) int {
		return strings.Compare(a.NativeID, b.NativeID)
	})
	return result
}
