package agent

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/desktop"
	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const deviceSyncInterval = 10 * time.Second

var errOpeningListener = errors.New("open device listener")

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
	Trust      *devicechannel.TrustState `json:"trust,omitempty"`
	Host       host.HostState            `json:"host"`
	Type       string                    `json:"type"`
	Identity   string                    `json:"identity,omitempty"`
	Name       string                    `json:"name,omitempty"`
	Engines    *host.EngineInventory     `json:"engines,omitempty"`
	HyperVRole host.HyperVRole           `json:"hypervRole,omitempty"`
	Inventory  *host.DeviceInventory     `json:"inventory,omitempty"`
	Profile    *host.DeviceProfileSample `json:"profile,omitempty"`
	Commands   []string                  `json:"commands,omitempty"`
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
	// ArchiveSource binds archive commands to a local provider for this connection.
	ArchiveSource func(ctx context.Context, directory, installationID string) nativearchive.Resolve
	// ArchiveStage binds the authorized target-device restore commands.
	ArchiveStage func(client devicechannel.Client, commands map[string]devicechannel.CommandHandler, installationID string)
	// StartRuntime loads/reloads the main-owned runtime before a connection; close must release it (even when err != nil).
	StartRuntime func(ctx context.Context, directory string) (Runtime, func(), error)
	// RetireHostVMEngine cleans up a managed VM engine during device retirement.
	RetireHostVMEngine func(context.Context, string) error
	// VMRestartRequired reports whether local VM retirement must resume after a reboot.
	VMRestartRequired func(error) bool
	// RetireManagedDocker cleans up a managed Docker package during device retirement.
	RetireManagedDocker func(context.Context, string) error
}

// Run owns the reconnect loop and retirement sequence for a running device service.
func Run(ctx context.Context, directory string, options Options) error {
	var removeService func() error
	if directory == service.StateDirectory() {
		removeService = service.RemoveService
	}
	return run(ctx, directory, options, removeService)
}

func run(ctx context.Context, directory string, options Options, removeService func() error) error {
	cfg, err := service.ReadConfig(directory)
	if err != nil {
		if removeService != nil && cfg.Identity != "" && cfg.Controller == "" && cfg.Credential == "" && isRetiring(directory, cfg.Identity) {
			return finishRetirement(ctx, directory, cfg.Identity, options, removeService)
		}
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
			if removeService == nil {
				return nil
			}
			closeRuntime()
			desktopSetup.Lock()
			defer desktopSetup.Unlock()
			return retireDevice(ctx, directory, cfg.Identity, options, removeService)
		}
		if ctx.Err() != nil {
			break
		}
		log.Printf("Controller connection: %v", err)
		if cfg.Listener != nil && !errors.Is(err, errOpeningListener) {
			// The Controller owns redial. Resume listening immediately after an accepted session.
			continue
		}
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
	hello := deviceMessage{
		Type: "hello", Host: host.ObserveHost(ctx), Identity: cfg.Identity, Name: cfg.Name, Inventory: &inventory, Commands: commands, Trust: client.TrustState(),
	}
	if inventory.OS == "windows" {
		hello.HyperVRole = host.HyperVUnobserved
	}
	state, err = deviceExchange(conn, hello)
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
		if conn.HandleServiceReply(state.Type, raw) {
			continue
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
	var client devicechannel.Client
	var err error
	var installationID string
	if !cfg.InsecureWS {
		trust, err := service.ReadTrust(directory)
		if err != nil {
			return err
		}
		var config *tls.Config
		if cfg.Listener == nil && (trust == nil || trust.Expired()) {
			ctx, cancel := context.WithTimeout(serviceContext, 25*time.Second)
			trust, config, err = service.Enroll(ctx, directory, cfg)
			cancel()
		} else if trust == nil {
			return errors.New("missing installed device identity")
		} else {
			config, err = trust.TLS(directory, cfg.Listener != nil)
		}
		if err != nil {
			return err
		}
		installationID = trust.InstallationID
		if cfg.Listener != nil {
			client = devicechannel.ManagedListener(directory)
		} else {
			origin, err := service.ControllerURL(trust.ManagementOrigin)
			if err != nil {
				return err
			}
			download, err := service.ControllerURL(cfg.Controller)
			if err != nil {
				return err
			}
			client = devicechannel.New(*origin, "").WithDownloadOrigin(*download)
		}
		client = client.WithTLS(config, trust.CA)
	} else {
		address, err := service.ControllerURL(cfg.Controller)
		if err != nil {
			return err
		}
		client = devicechannel.New(*address, cfg.Credential)
	}
	if cfg.Listener != nil {
		var closeListener func()
		client, closeListener, err = client.Listen(serviceContext, cfg.Listener.Address)
		if err != nil {
			return fmt.Errorf("%w: %w", errOpeningListener, err)
		}
		defer closeListener()
	}
	ctx, stop := context.WithCancel(serviceContext)
	defer stop()
	commands := make(map[string]devicechannel.CommandHandler)
	client.RegisterAssets(serviceContext, commands)
	defer client.RegisterTrust(serviceContext, commands, directory, cfg)()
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
	if client.UsesManagementTLS() {
		var resolve nativearchive.Resolve
		if provider, ok := runtime.(interface {
			ArchiveSource(context.Context) nativearchive.Resolve
		}); ok {
			resolve = provider.ArchiveSource(ctx)
		}
		var dockerResolve nativearchive.Resolve
		if options.ArchiveSource != nil {
			dockerResolve = options.ArchiveSource(ctx, directory, installationID)
		}
		vmResolve := resolve
		if vmResolve != nil || dockerResolve != nil {
			resolve = func(commandContext context.Context, request nativearchive.Request) (*nativearchive.Package, func(), error) {
				if request.VMDisk != nil {
					if vmResolve == nil || request.VMDisk.ReleaseAuthority.Identity.InstallationID != installationID {
						return nil, nil, nativearchive.ErrSourceUnsupported
					}
					return vmResolve(commandContext, request)
				}
				if dockerResolve == nil {
					return nil, nil, nativearchive.ErrSourceUnsupported
				}
				return dockerResolve(commandContext, request)
			}
		}
		nativearchive.Register(client, commands, resolve)
		if options.ArchiveStage != nil {
			options.ArchiveStage(client, commands, installationID)
		}
		if provider, ok := runtime.(interface {
			RegisterArchiveStage(devicechannel.Client, map[string]devicechannel.CommandHandler, string)
		}); ok {
			provider.RegisterArchiveStage(client, commands, installationID)
		}
	}
	connectCtx, cancel := context.WithTimeout(serviceContext, 25*time.Second)
	conn, state, err := connectDevice(connectCtx, client, cfg, options.Host, slices.Sorted(maps.Keys(commands)))
	cancel()
	if err != nil {
		return err
	}
	defer conn.Close()
	cleanup := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer cleanup()
	states := make(chan deviceState)
	done := make(chan error, 1)
	go func() { done <- readDeviceControl(ctx, conn, commands, states) }()
	log.Printf("Device %s connected; admission %s", state.MachineID, state.Admission)
	if cfg.Listener == nil {
		if err := service.RecordRegistration(directory, cfg.Identity, state.MachineID); err != nil {
			log.Printf("Record registration: %v", err)
		}
	}
	engines := make(chan host.EngineObservation, 1)
	observed := make(chan struct{})
	go func() {
		defer close(observed)
		host.ObserveEngineChanges(ctx, options.Host, engines)
	}()
	defer func() {
		stop()
		<-observed
	}()
	var engineReport host.EngineObservation
	nextSampleAt := time.Now()
	timer := time.NewTimer(nextDeviceSync(state.Profile, nextSampleAt))
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-done:
			return err
		case observation := <-engines:
			if observation.Engines != nil {
				engineReport.Engines = observation.Engines
			}
			if engineReport.HyperVRole == "" || observation.HyperVRole != host.HyperVUnobserved {
				engineReport.HyperVRole = observation.HyperVRole
			}
		case <-timer.C:
			message := deviceMessage{
				Type: "sync", Host: host.ObserveHost(ctx), Engines: engineReport.Engines,
				HyperVRole: engineReport.HyperVRole, Trust: client.TrustState(),
			}
			engineReport = host.EngineObservation{}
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
