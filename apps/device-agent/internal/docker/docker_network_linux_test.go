package docker

import (
	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"testing"
)

func TestLinuxNetworkDriverAvailableBeforeRuntimeSetup(t *testing.T) {
	if ChannelHandlers(t.Context(), devicechannel.Client{}, t.TempDir())["docker.network.open"] == nil {
		t.Fatal("network capability must not depend on a pre-existing Runtime file")
	}
}

func TestNetworkRuntimeBoundToOriginalEngine(t *testing.T) {
	cmd := networkCommand{dockerChannelCommand: dockerChannelCommand{EngineID: "engine"}, ExpectedPort: 8444, InstallationID: "owner", RuntimeID: "docker", AgentID: "runtime"}
	runtime := localNetworkRuntime{Host: "127.0.0.1", Port: 8444, DockerHost: "unix:///var/run/docker.sock", EngineID: "engine", InstallationID: "owner", RuntimeID: "docker", AgentID: "runtime"}
	if !runtime.matches(cmd) {
		t.Fatal("loopback Runtime did not match")
	}
	for name, modify := range map[string]func(*localNetworkRuntime){
		"host":         func(r *localNetworkRuntime) { r.Host = "0.0.0.0" },
		"port":         func(r *localNetworkRuntime) { r.Port++ },
		"docker":       func(r *localNetworkRuntime) { r.DockerHost = "unix:///tmp/other.sock" },
		"engine":       func(r *localNetworkRuntime) { r.EngineID += "2" },
		"installation": func(r *localNetworkRuntime) { r.InstallationID += "2" },
		"runtime":      func(r *localNetworkRuntime) { r.RuntimeID += "2" },
		"agent":        func(r *localNetworkRuntime) { r.AgentID += "2" },
	} {
		other := runtime
		modify(&other)
		if other.matches(cmd) {
			t.Errorf("%s mismatch accepted", name)
		}
	}
}
