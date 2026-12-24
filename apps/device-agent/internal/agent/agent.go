package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/desktop"
	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const deviceSyncInterval = 10 * time.Second

var errDeviceRetired = errors.New("this device registration was retired")

type deviceProfileSettings struct {
	Revision        int `json:"revision"`
	IntervalSeconds int `json:"intervalSeconds"`
}

type deviceState struct {
	Type      string                 `json:"type"`
	MachineID string                 `json:"machineId"`
	Admission string                 `json:"admission"`
	Profile   *deviceProfileSettings `json:"profile,omitempty"`
}

type deviceMessage struct {
	Host      host.HostState            `json:"host"`
	Type      string                    `json:"type"`
	Identity  string                    `json:"identity,omitempty"`
	Name      string                    `json:"name,omitempty"`
	Engines   *host.EngineInventory     `json:"engines,omitempty"`
	Inventory *host.DeviceInventory     `json:"inventory,omitempty"`
	Profile   *host.DeviceProfileSample `json:"profile,omitempty"`
	Commands  []string                  `json:"commands,omitempty"`
}

// Runtime is a main-owned runtime (VM runtime) loaded for a connection. A nil Runtime means none.
type Runtime interface {
	RegisterHandlers(client devicechannel.Client, commands map[string]devicechannel.CommandHandler)
	Wait()
}

type Options struct {
	// Host supplies main-owned Docker/VM/power inventory callbacks.
	Host host.Dependencies
	// RegisterCommands registers main-owned command handlers (power, Docker, VM) for one connection.
	// runtimePrepared is signaled when a runtime change requires reconnecting/reloading.
	RegisterCommands func(serviceContext context.Context, client devicechannel.Client, directory string, commands map[string]devicechannel.CommandHandler, runtimePrepared func())
	// StartRuntime loads/reloads the main-owned runtime before a connection; close must release it (even when err != nil).
	StartRuntime func(ctx context.Context, directory string) (Runtime, func(), error)
	// RetireHostVMEngine cleans up a managed VM engine during device retirement.
	RetireHostVMEngine func(context.Context, string) error
	// VMRestartRequired reports whether a VM retirement error requires exiting the service without removing config.
	VMRestartRequired func(error) bool
	// RetireManagedDocker cleans up a managed Docker package during device retirement.
	RetireManagedDocker func(context.Context, string) error
}

// Register opens one hello connection (no commands) for device installation and returns the registered machine ID.
func Register(ctx context.Context, cfg service.Config, hostDeps host.Dependencies) (string, error) {
	address, err := service.ControllerURL(cfg.Controller)
	if err != nil {
		return "", err
	}
	client := devicechannel.New(*address, cfg.Credential)
	conn, state, err := connectDevice(ctx, client, cfg, hostDeps, nil)
	if err != nil {
		return "", err
	}
	_ = conn.Close()
	return state.MachineID, nil
}

// Run owns the reconnect loop and retirement sequence for a running device service.
func Run(ctx context.Context, directory string, options Options) error {
	cfg, err := service.ReadConfig(directory)
	if err != nil {
		return err
	}
	runtime, closeRuntime, err := loadRuntime(ctx, directory, options.StartRuntime)
	defer func() { closeRuntime() }()
	if err != nil {
		log.Printf("VM runtime configuration: %v", err)
	}
	var desktopSetup sync.Mutex
	for ctx.Err() == nil {
		err := serveConnection(ctx, cfg, directory, runtime, &desktopSetup, options)
		if err == nil {
			closeRuntime()
			runtime, closeRuntime, err = loadRuntime(ctx, directory, options.StartRuntime)
			if err == nil {
				continue
			}
		}
		if errors.Is(err, errDeviceRetired) {
			log.Print(err)
			if directory != service.StateDirectory() {
				return nil
			}
			closeRuntime()
			if options.RetireHostVMEngine != nil {
				if err := options.RetireHostVMEngine(ctx, directory); err != nil {
					log.Printf("Managed VM engine kept for local reconciliation: %v", err)
					if options.VMRestartRequired != nil && options.VMRestartRequired(err) {
						return nil
					}
				}
			}
			if err := service.RemoveFile(filepath.Join(directory, "vm-runtime.json")); err != nil {
				return fmt.Errorf("remove retired VM runtime configuration: %w", err)
			}
			if options.RetireManagedDocker != nil {
				if err := options.RetireManagedDocker(ctx, directory); err != nil {
					return fmt.Errorf("remove managed Docker package: %w", err)
				}
			}
			desktopSetup.Lock()
			desktopErr := desktop.Retire(ctx, directory, cfg.Identity)
			if desktopErr == nil {
				desktopErr = desktop.RemoveManagedDesktopAccount(ctx, directory, cfg.Identity)
			}
			desktopSetup.Unlock()
			if errors.Is(desktopErr, desktop.ErrCleanupPending) {
				log.Print(desktopErr)
				desktopErr = nil
			}
			if desktopErr != nil {
				return fmt.Errorf("remove retired device desktop: %w", desktopErr)
			}
			if err := os.RemoveAll(filepath.Join(directory, "tools")); err != nil {
				return fmt.Errorf("remove retired device tools: %w", err)
			}
			if err := service.RemoveService(); err != nil {
				return fmt.Errorf("remove retired device service: %w", err)
			}
			return service.RemoveFile(filepath.Join(directory, "device.json"))
		}
		if ctx.Err() != nil {
			break
		}
		log.Printf("Controller connection: %v", err)
		select {
		case <-ctx.Done():
		case <-time.After(3 * time.Second):
		}
	}
	return nil
}

func loadRuntime(ctx context.Context, directory string, start func(context.Context, string) (Runtime, func(), error)) (Runtime, func(), error) {
	if start == nil {
		return nil, func() {}, nil
	}
	runtime, closeRuntime, err := start(ctx, directory)
	if closeRuntime == nil {
		closeRuntime = func() {}
	}
	return runtime, closeRuntime, err
}

func connectDevice(ctx context.Context, client devicechannel.Client, cfg service.Config, hostDeps host.Dependencies, commands []string) (*devicechannel.Control, deviceState, error) {
	var state deviceState
	inventory, err := host.CollectDeviceInventory(ctx, hostDeps)
	if err != nil {
		return nil, state, err
	}
	conn, err := client.OpenControl(ctx, "/v1/devices/connect")
	if err != nil {
		return nil, state, err
	}
	inventory.MarkControlPath(conn.LocalIP())
	state, err = deviceExchange(conn, deviceMessage{
		Type: "hello", Host: host.ObserveHost(ctx), Identity: cfg.Identity, Name: cfg.Name, Inventory: &inventory, Commands: commands,
	})
	if err != nil {
		_ = conn.Close()
		return nil, state, err
	}
	return conn, state, nil
}

func deviceExchange(conn *devicechannel.Control, message deviceMessage) (deviceState, error) {
	var state deviceState
	if err := conn.Send(message, deviceSyncInterval); err != nil {
		return state, err
	}
	if err := conn.Receive(&state, deviceSyncInterval); err != nil {
		return state, err
	}
	return state, deviceStateError(state)
}

func deviceStateError(state deviceState) error {
	switch state.Type {
	case "state":
		if state.MachineID == "" {
			return errors.New("Controller returned an incomplete device state")
		}
		return nil
	case "retired":
		return errDeviceRetired
	case "denied":
		return errors.New("Controller rejected the installed device identity")
	default:
		return errors.New("Controller returned an unknown device message")
	}
}

func readDeviceControl(ctx context.Context, conn *devicechannel.Control, commands map[string]devicechannel.CommandHandler, states chan<- deviceState) error {
	for {
		var raw json.RawMessage
		if err := conn.Receive(&raw, 3*deviceSyncInterval); err != nil {
			return err
		}
		var state deviceState
		if err := json.Unmarshal(raw, &state); err != nil {
			return err
		}
		if handler := commands[state.Type]; handler != nil {
			if err := handler(ctx, raw); err != nil {
				return err
			}
			continue
		}
		if err := deviceStateError(state); err != nil {
			return err
		}
		select {
		case states <- state:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func serveConnection(serviceContext context.Context, cfg service.Config, directory string, runtime Runtime, desktopSetup *sync.Mutex, options Options) error {
	address, err := service.ControllerURL(cfg.Controller)
	if err != nil {
		return err
	}
	client := devicechannel.New(*address, cfg.Credential)
	commands := make(map[string]devicechannel.CommandHandler)
	desktop.Register(client, commands, desktopSetup, directory, cfg.Identity)
	runtimePrepared := make(chan struct{}, 1)
	if options.RegisterCommands != nil {
		options.RegisterCommands(serviceContext, client, directory, commands, func() {
			select {
			case runtimePrepared <- struct{}{}:
			default:
			}
		})
	}
	if runtime != nil {
		runtime.RegisterHandlers(client, commands)
	}
	connectCtx, cancel := context.WithTimeout(serviceContext, 25*time.Second)
	conn, state, err := connectDevice(connectCtx, client, cfg, options.Host, slices.Sorted(maps.Keys(commands)))
	cancel()
	if err != nil {
		return err
	}
	ctx, stop := context.WithCancel(serviceContext)
	defer stop()
	defer conn.Close()
	cleanup := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer cleanup()
	states := make(chan deviceState)
	done := make(chan error, 1)
	go func() { done <- readDeviceControl(ctx, conn, commands, states) }()
	engines := make(chan host.EngineInventory, 1)
	go host.ObserveEngineChanges(ctx, options.Host, engines)
	var engineReport *host.EngineInventory
	log.Printf("Device %s connected; admission %s", state.MachineID, state.Admission)
	nextSampleAt := time.Now()
	timer := time.NewTimer(nextDeviceSync(state.Profile, nextSampleAt))
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-done:
			return err
		case inventory := <-engines:
			engineReport = &inventory
		case <-timer.C:
			message := deviceMessage{Type: "sync", Host: host.ObserveHost(ctx), Engines: engineReport}
			engineReport = nil
			if state.Profile != nil && !time.Now().Before(nextSampleAt) {
				message.Profile = host.SampleDeviceProfile(state.Profile.Revision)
				nextSampleAt = time.Now().Add(time.Duration(state.Profile.IntervalSeconds) * time.Second)
			}
			if err := conn.Send(message, deviceSyncInterval); err != nil {
				return err
			}
		case <-runtimePrepared:
			return nil
		case next := <-states:
			if next.Admission != state.Admission {
				log.Printf("Admission changed to %s", next.Admission)
			}
			if next.Profile != nil && (state.Profile == nil || next.Profile.Revision != state.Profile.Revision) {
				nextSampleAt = time.Now()
			}
			state = next
			timer.Reset(nextDeviceSync(state.Profile, nextSampleAt))
		}
	}
}

func nextDeviceSync(profile *deviceProfileSettings, nextSampleAt time.Time) time.Duration {
	if profile != nil && profile.IntervalSeconds >= 1 && profile.IntervalSeconds <= 60 {
		return min(deviceSyncInterval, max(time.Until(nextSampleAt), 0))
	}
	return deviceSyncInterval
}
