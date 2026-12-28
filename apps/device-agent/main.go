package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"

	"github.com/hitchlet/hitchlet/device-agent/internal/agent"
	"github.com/hitchlet/hitchlet/device-agent/internal/desktop"
	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/devicetools"
	"github.com/hitchlet/hitchlet/device-agent/internal/docker"
	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/power"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
	"github.com/hitchlet/hitchlet/device-agent/internal/tenant"
	"github.com/hitchlet/hitchlet/device-agent/internal/vm"
)

const version = "0.2.1"

func hostDependencies() host.Dependencies {
	return host.Dependencies{
		DockerEngines:  docker.ObserveEngines,
		VMEngine:       vm.ObserveEngine,
		PowerInventory: power.CollectInventory,
	}
}

func registerDeviceForInstall(ctx context.Context, cfg service.Config) (string, error) {
	return agent.Register(ctx, cfg, hostDependencies())
}

func reconcileDesktopAfterMissingConfig(ctx context.Context, directory string) error {
	if desktop.Platform != "macos" {
		return nil
	}
	return desktop.ReconcileRetiredDesktopAccount(ctx, directory)
}

func agentOptions() agent.Options {
	return agent.Options{
		Host: hostDependencies(),
		RegisterCommands: func(ctx context.Context, client devicechannel.Client, directory string, commands map[string]devicechannel.CommandHandler, runtimePrepared func()) {
			power.Register(client, commands)
			maps.Copy(commands, docker.ChannelHandlers(ctx, client, directory))
			vm.RegisterSetup(ctx, client, directory, commands, runtimePrepared)
		},
		StartRuntime:        vm.StartAgentRuntime,
		RetireHostVMEngine:  vm.RetireHostEngine,
		VMRestartRequired:   vm.RestartRequired,
		RetireManagedDocker: docker.RetireManaged,
	}
}

func toolAction(out io.Writer, action, description string) command {
	const arguments = "<tool[@version]>"
	return command{
		name: action, description: description, arguments: arguments,
		run: func(args []string) error {
			return tenant.Action(out, action, args)
		},
	}
}

func commands(out io.Writer) command {
	return command{
		name: "hitchlet", description: "Hitchlet device and workload command line.",
		children: []command{
			{name: "install", description: "Register this device and install its management service.",
				arguments: "(--controller <url> [--listen <host:port> [--tls-cert <file> --tls-key <file>]] | --installation-id <id> --listen <host:port> --origin <https-url>) [--name <name>]", run: func(args []string) error {
					return service.Install(args, service.InstallCallbacks{
						Prepare:  reconcileDesktopAfterMissingConfig,
						Register: registerDeviceForInstall,
					})
				}},
			{name: "connection", description: "Export the installed connection declaration. A listener declaration contains its pairing credential.",
				arguments: "[--origin <device-url>] [--state <directory>]", run: func(args []string) error { return service.ExportConnection(out, args) }},
			{name: "agent", description: "Run the device management service.",
				arguments: "[--state <directory>]", run: func(args []string) error {
					return service.RunAsService(args, func(ctx context.Context, directory string) error {
						return agent.Run(ctx, directory, agentOptions())
					})
				}},
			{name: "init", description: "Mount required tools and start a workload.",
				arguments: "[--tool <tool[@version]>] -- <command> [args...]", run: tenant.StartWorkload},
			{name: "template", description: "Transfer a stopped Hyper-V export between devices.", children: []command{
				{name: "capture", description: "Package a stopped Windows Hyper-V VM for Registry publication.",
					arguments: "<vm-guid> <template-name> <template.tar|template.tar.gz>", run: func(args []string) error {
						return vm.CaptureWindowsTemplate(out, args)
					}},
				{name: "pack", description: "Package an export for publication.",
					arguments: "<descriptor.json> <template.tar|template.tar.gz>", run: func(args []string) error {
						return vm.TemplateCommand(out, "pack", args)
					}},
				{name: "import", description: "Verify and register a local Hyper-V template.",
					arguments: "<template.tar|template.tar.gz>", run: func(args []string) error {
						return vm.TemplateCommand(out, "import", args)
					}},
			}},
			{name: "tool", description: "Manage tools in the current lease.", children: []command{
				{name: "prewarm", description: "Cache a Windows tool VHDX by immutable Registry manifest.",
					arguments: "<registry-origin> <repository> <manifest-digest> [credential-json-file]", run: func(args []string) error {
						return vm.PrewarmToolDisk(out, args)
					}},
				{name: "install", description: "Install a tool image on the registered device.",
					arguments: "<name> <sha256:digest> <image-or-url>", run: func(args []string) error {
						return devicetools.Install(out, args)
					}},
				{name: "remove-installed", description: "Remove a device tool image installation.",
					arguments: "<name> <sha256:digest>", run: devicetools.Remove},
				toolAction(out, "prepare", "Check the cached tool artifact."),
				toolAction(out, "mount", "Mount and activate the selected tool."),
				{name: "run", description: "Run the active tool's entry point.",
					arguments: "<tool[@version]> -- [args...]", run: tenant.RunTool},
				{name: "env", description: "Print the active tool's exported paths as JSON.",
					arguments: "<tool[@version]> --json", run: func(args []string) error {
						return tenant.Environment(out, args)
					}},
				{name: "launch", description: "Run an entry generated by Runtime and hold its mount lease.",
					arguments: "<lock> <entry> <program> -- [args...]", run: tenant.LaunchTool},
				toolAction(out, "deactivate", "Withdraw the tool's command entries."),
				toolAction(out, "unmount", "Detach the tool from this lease."),
			}},
			{name: "profile", description: "Sample host or lease performance.",
				arguments: "[--once]", run: func(args []string) error { return host.ProfileCommand(out, args) }},
			{name: "version", description: "Print the Hitchlet CLI version.",
				run: func(args []string) error {
					if len(args) != 0 {
						return errors.New("usage: hitchlet version")
					}
					_, err := fmt.Fprintln(out, version)
					return err
				}},
		},
	}
}

func main() {
	root := commands(os.Stdout)
	if err := root.dispatch(os.Stdout, root.name, os.Args[1:]); err != nil {
		var status tenant.CommandExit
		if errors.As(err, &status) {
			os.Exit(int(status))
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
