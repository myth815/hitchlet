package main

import (
	"context"
	"encoding/json"
	"regexp"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

var relayID = regexp.MustCompile(`^[a-f0-9-]{36}$`)

type dockerChannelCommand struct {
	ID          string `json:"id"`
	EngineID    string `json:"engineId"`
	OperationID string `json:"operationId"`
}

func dockerStreamPath(id string) string {
	return "/v1/devices/docker/" + id
}

func dockerChannelHandlers(serviceContext context.Context, client devicechannel.Client, directory string) map[string]deviceCommandHandler {
	handle := func(run func(context.Context, dockerChannelCommand)) deviceCommandHandler {
		return func(ctx context.Context, raw json.RawMessage) error {
			var command dockerChannelCommand
			if err := json.Unmarshal(raw, &command); err != nil {
				return err
			}
			go run(ctx, command)
			return nil
		}
	}
	return map[string]deviceCommandHandler{
		"docker.open": handle(func(ctx context.Context, command dockerChannelCommand) {
			openDockerRelay(ctx, client, command)
		}),
		"docker.install": handle(func(_ context.Context, command dockerChannelCommand) {
			// Installation is tied to the service and durable operation, not a socket.
			installDockerForController(serviceContext, client, directory, command.ID, command.OperationID)
		}),
		"docker.disk": handle(func(ctx context.Context, command dockerChannelCommand) {
			sendDockerDiskFacts(ctx, client, command)
		}),
	}
}
