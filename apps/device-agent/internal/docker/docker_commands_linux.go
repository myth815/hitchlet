package docker

import (
	"context"
	"encoding/json"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

func registerPlatformDockerCommands(serviceContext context.Context, client devicechannel.Client, directory string, commands map[string]devicechannel.CommandHandler) {
	handle := func(run func(context.Context, dockerChannelCommand)) devicechannel.CommandHandler {
		return func(ctx context.Context, raw json.RawMessage) error {
			var command dockerChannelCommand
			if err := json.Unmarshal(raw, &command); err != nil {
				return err
			}
			go run(ctx, command)
			return nil
		}
	}
	commands["docker.install.checked"] = handle(func(_ context.Context, command dockerChannelCommand) {
		// Installation is tied to the service and durable operation, not a socket.
		installDockerForController(serviceContext, client, directory, command.ID)
	})
	commands["docker.retire.checked"] = handle(func(_ context.Context, command dockerChannelCommand) {
		retireDockerForController(serviceContext, client, directory, command.ID)
	})
	commands["docker.disk"] = handle(func(ctx context.Context, command dockerChannelCommand) {
		sendDockerDiskFacts(ctx, client, command.ID)
	})
	// The Linux driver is available before local Runtime provisioning.
	// Revalidate the installed listener on each dial.
	commands["docker.network.open"] = func(ctx context.Context, raw json.RawMessage) error {
		var command networkCommand
		if err := json.Unmarshal(raw, &command); err != nil {
			return err
		}
		go openNetworkRuntime(ctx, client, command)
		return nil
	}
	commands["docker.project.open"] = func(ctx context.Context, raw json.RawMessage) error {
		var command projectCommand
		if err := json.Unmarshal(raw, &command); err != nil {
			return err
		}
		go openProjectService(ctx, client, command)
		return nil
	}
	commands["docker.registry.open"] = func(ctx context.Context, raw json.RawMessage) error {
		var command registryCommand
		if err := json.Unmarshal(raw, &command); err != nil {
			return err
		}
		go openDockerRegistry(ctx, client, command)
		return nil
	}
}
