package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/agent"
	"github.com/hitchlet/hitchlet/device-agent/internal/desktop"
	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/power"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const version = "0.2.1"

const windowsPowerShell = "powershell.exe"

var relayID = regexp.MustCompile(`^[a-f0-9-]{36}$`)

func hostDependencies() host.Dependencies {
	return host.Dependencies{
		DockerEngines:  observeDockerEngines,
		VMEngine:       observeVMEngine,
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
			maps.Copy(commands, dockerChannelHandlers(ctx, client, directory))
			registerVMEngineSetup(ctx, client, directory, commands, runtimePrepared)
		},
		StartRuntime:        startAgentRuntime,
		RetireHostVMEngine:  retireHostVMEngine,
		VMRestartRequired:   func(err error) bool { return errors.Is(err, errVMEngineRestartRequired) },
		RetireManagedDocker: retireManagedDocker,
	}
}

type commandExit int

func (e commandExit) Error() string { return fmt.Sprintf("tool exited with status %d", e) }

type toolReferences []string

func (t *toolReferences) String() string { return strings.Join(*t, ",") }
func (t *toolReferences) Set(value string) error {
	*t = append(*t, value)
	return nil
}

func startWorkload(args []string) error {
	if runtime.GOOS != "linux" {
		return errors.New("workload bootstrap is currently available on Linux")
	}
	flags := flag.NewFlagSet("hitchlet init", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var required toolReferences
	flags.Var(&required, "tool", "required tool reference")
	if err := flags.Parse(args); err != nil {
		return err
	}
	workload := flags.Args()
	if len(workload) == 0 {
		return errors.New("usage: hitchlet init [--tool <tool[@version]>] -- <command> [args...]")
	}
	directory := os.Getenv("HITCHLET_TOOL_BIN")
	if directory == "" {
		directory = "/run/hitchlet-tools/bin"
	}
	path := os.Getenv("PATH")
	prefix := directory + string(os.PathListSeparator)
	if path != directory && !strings.HasPrefix(path, prefix) {
		if err := os.Setenv("PATH", prefix+path); err != nil {
			return err
		}
	}
	for _, tool := range required {
		if _, err := requestStartupTool("mount", tool); err != nil {
			return fmt.Errorf("startup tool %s: %w", tool, err)
		}
	}
	if os.Getenv("HITCHLET_STARTUP_RECEIPT") == "1" {
		if _, err := requestStartupTool("ready", "hitchlet"); err != nil {
			return fmt.Errorf("startup tool receipt: %w", err)
		}
	}
	return execute(workload[0], workload)
}

func runTool(args []string) error {
	if len(args) < 2 || args[1] != "--" {
		return errors.New("usage: hitchlet tool run <tool[@version]> -- [args...]")
	}
	result, err := requestTool("run", args[0])
	if err != nil {
		return err
	}
	if !filepath.IsAbs(result.Command) {
		return errors.New("Runtime did not return an absolute command path")
	}
	return execute(result.Command, append([]string{result.Command}, args[2:]...))
}

func toolAction(out io.Writer, action, description string) command {
	const arguments = "<tool[@version]>"
	return command{
		name: action, description: description, arguments: arguments,
		run: func(args []string) error {
			if len(args) != 1 {
				return fmt.Errorf("usage: hitchlet tool %s %s", action, arguments)
			}
			result, err := requestTool(action, args[0])
			if err != nil {
				return err
			}
			if result.MountPath != "" {
				_, err = fmt.Fprintln(out, result.MountPath)
			}
			return err
		},
	}
}

func commands(out io.Writer) command {
	return command{
		name: "hitchlet", description: "Hitchlet device and workload command line.",
		children: []command{
			{name: "install", description: "Register this device and install its management service.",
				arguments: "--controller <url> [--name <name>]", run: func(args []string) error {
					return service.Install(args, service.InstallCallbacks{
						Prepare:  reconcileDesktopAfterMissingConfig,
						Register: registerDeviceForInstall,
					})
				}},
			{name: "agent", description: "Run the device management service.",
				arguments: "[--state <directory>]", run: func(args []string) error {
					return service.RunAsService(args, func(ctx context.Context, directory string) error {
						return agent.Run(ctx, directory, agentOptions())
					})
				}},
			{name: "init", description: "Mount required tools and start a workload.",
				arguments: "[--tool <tool[@version]>] -- <command> [args...]", run: startWorkload},
			{name: "tool", description: "Manage tools in the current lease.", children: []command{
				{name: "install", description: "Install a tool image on the registered device.",
					arguments: "<name> <sha256:digest> <image-or-url>", run: func(args []string) error {
						return installDeviceTool(out, args)
					}},
				{name: "remove-installed", description: "Remove a device tool image installation.",
					arguments: "<name> <sha256:digest>", run: removeDeviceTool},
				toolAction(out, "prepare", "Check the cached tool artifact."),
				toolAction(out, "mount", "Mount and activate the selected tool."),
				{name: "run", description: "Run the active tool's entry point.",
					arguments: "<tool[@version]> -- [args...]", run: runTool},
				{name: "env", description: "Print the active tool's exported paths as JSON.",
					arguments: "<tool[@version]> --json", run: func(args []string) error {
						if len(args) != 2 || args[1] != "--json" {
							return errors.New("usage: hitchlet tool env <tool[@version]> --json")
						}
						result, err := requestTool("env", args[0])
						if err != nil {
							return err
						}
						if result.Environment == nil {
							return errors.New("Runtime did not return tool environment")
						}
						return json.NewEncoder(out).Encode(result.Environment)
					}},
				{name: "launch", description: "Run an entry generated by Runtime and hold its mount lease.",
					arguments: "<lock> <entry> <program> -- [args...]", run: launchTool},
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
		var status commandExit
		if errors.As(err, &status) {
			os.Exit(int(status))
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
