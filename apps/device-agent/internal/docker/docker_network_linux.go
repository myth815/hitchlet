package docker

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"strconv"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

type networkCommand struct {
	dockerChannelCommand
	ExpectedPort   uint16 `json:"expectedPort"`
	InstallationID string `json:"installationId"`
	RuntimeID      string `json:"runtimeIdentityId"`
	AgentID        string `json:"agentId"`
}

// Read the identity, listener and registered storage from the two documented
// Linux Runtime deployments.
type localNetworkRuntime struct {
	Host           string                 `json:"host"`
	Port           uint16                 `json:"port"`
	DockerHost     string                 `json:"dockerHost"`
	EngineID       string                 `json:"nativeEngineId"`
	InstallationID string                 `json:"installationId"`
	RuntimeID      string                 `json:"runtimeIdentityId"`
	AgentID        string                 `json:"agentId"`
	StorageRoots   []dockerArchiveBacking `json:"storageRoots"`
}

func localNetworkRuntimes() []localNetworkRuntime {
	var bindings []localNetworkRuntime
	for _, file := range []string{"/etc/hitchlet/runtime-agent.json", "/etc/hitchlet/runtime-agent/runtime-agent.json"} {
		data, err := os.ReadFile(file)
		var runtime localNetworkRuntime
		if err == nil && json.Unmarshal(data, &runtime) == nil && runtime.valid() {
			bindings = append(bindings, runtime)
		}
	}
	return bindings
}

func (runtime localNetworkRuntime) valid() bool {
	return runtime.Host == "127.0.0.1" && runtime.Port > 0 && runtime.DockerHost == "unix://"+systemDockerSocket &&
		runtime.EngineID != "" && runtime.InstallationID != "" && runtime.RuntimeID != "" && runtime.AgentID != ""
}

func (runtime localNetworkRuntime) matches(command networkCommand) bool {
	return runtime.valid() && runtime.Port == command.ExpectedPort &&
		runtime.EngineID == command.EngineID && runtime.InstallationID == command.InstallationID &&
		runtime.RuntimeID == command.RuntimeID && runtime.AgentID == command.AgentID
}

func openNetworkRuntime(ctx context.Context, client devicechannel.Client, command networkCommand) {
	if !relayID.MatchString(command.ID) {
		return
	}
	setup, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for _, runtime := range localNetworkRuntimes() {
		if !runtime.matches(command) {
			continue
		}
		socket, engine := findCurrentDocker(setup, runtime.EngineID)
		if socket != systemDockerSocket || engine.OSType != "linux" {
			return
		}
		var dialer net.Dialer
		local, err := dialer.DialContext(setup, "tcp4", net.JoinHostPort(runtime.Host, strconv.Itoa(int(runtime.Port))))
		if err == nil {
			_ = client.Relay(ctx, setup, command.ID, local)
		}
		return
	}
}
