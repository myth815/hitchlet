package docker

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

var relayID = regexp.MustCompile(`^[a-f0-9-]{36}$`)

type localDockerInfo struct {
	ID            string
	ServerVersion string
	DockerRootDir string
	OSType        string
}

type dockerChannelCommand struct {
	ID       string `json:"id"`
	EngineID string `json:"engineId"`
}

type dockerInstallReceipt struct {
	Type     string `json:"type"`
	NativeID string `json:"nativeId,omitempty"`
	Version  string `json:"version,omitempty"`
	Managed  *bool  `json:"managed,omitempty"`
	Issue    string `json:"issue,omitempty"`
}

func ChannelHandlers(service context.Context, client devicechannel.Client, directory string) map[string]devicechannel.CommandHandler {
	commands := map[string]devicechannel.CommandHandler{
		"docker.open": func(ctx context.Context, raw json.RawMessage) error {
			var command dockerChannelCommand
			if err := json.Unmarshal(raw, &command); err != nil {
				return err
			}
			go openDockerRelay(ctx, client, command)
			return nil
		},
	}
	registerPlatformDockerCommands(service, client, directory, commands)
	return commands
}

func dockerContainerOS(os string) string {
	if os == "linux" || os == "windows" {
		return os
	}
	return ""
}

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
	local, err := dialLocalDocker(setup, address)
	if err != nil {
		return
	}
	_ = client.Relay(ctx, setup, command.ID, local)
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

func readLocalDockerInfo(ctx context.Context, address string) (localDockerInfo, error) {
	var info localDockerInfo
	transport := localDockerTransport(address)
	defer transport.CloseIdleConnections()
	err := localDockerRead(ctx, transport, "/info", &info)
	return info, err
}

func localDockerTransport(address string) *http.Transport {
	return &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialLocalDocker(ctx, address)
		},
	}
}

func localDockerRead(ctx context.Context, transport *http.Transport, path string, target any) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker"+path, nil)
	if err != nil {
		return err
	}
	response, err := transport.RoundTrip(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("Docker inventory returned HTTP %d", response.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(response.Body, 1024*1024)).Decode(target)
}
