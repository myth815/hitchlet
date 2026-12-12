package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"maps"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

const deviceSyncInterval = 10 * time.Second

var relayID = regexp.MustCompile(`^[a-f0-9-]{36}$`)

var errDeviceRetired = errors.New("this device registration was retired")

type deviceConfig struct {
	Controller string `json:"controller"`
	Identity   string `json:"identity"`
	Credential string `json:"credential"`
	Name       string `json:"name,omitempty"`
}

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
	Host      hostState            `json:"host"`
	Type      string               `json:"type"`
	Identity  string               `json:"identity,omitempty"`
	Name      string               `json:"name,omitempty"`
	Engines   *engineInventory     `json:"engines,omitempty"`
	Inventory *deviceInventory     `json:"inventory,omitempty"`
	Profile   *deviceProfileSample `json:"profile,omitempty"`
	Commands  []string             `json:"commands,omitempty"`
}

func controllerURL(value string) (*url.URL, error) {
	address, err := url.Parse(value)
	if err != nil || (address.Scheme != "http" && address.Scheme != "https") ||
		address.Hostname() == "" || address.User != nil ||
		(address.Path != "" && address.Path != "/") || address.RawQuery != "" || address.Fragment != "" {
		return nil, errors.New("provide the Controller origin, for example http://controller:14301")
	}
	address.Path = ""
	return address, nil
}

func newDeviceConfig(controller, name string) deviceConfig {
	id := make([]byte, 16)
	rand.Read(id)
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	secret := make([]byte, 32)
	rand.Read(secret)
	return deviceConfig{
		Controller: controller,
		Identity:   fmt.Sprintf("%x-%x-%x-%x-%x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:16]),
		Credential: base64.RawURLEncoding.EncodeToString(secret),
		Name:       name,
	}
}

func readDeviceConfig(directory string) (deviceConfig, error) {
	var cfg deviceConfig
	file, err := os.Open(filepath.Join(directory, "device.json"))
	if err != nil {
		return cfg, err
	}
	defer file.Close()
	if err := json.NewDecoder(io.LimitReader(file, 16384)).Decode(&cfg); err != nil {
		return cfg, fmt.Errorf("read installed device identity: %w", err)
	}
	if _, err := controllerURL(cfg.Controller); err != nil || cfg.Identity == "" || cfg.Credential == "" {
		return cfg, errors.New("installed device identity is incomplete")
	}
	return cfg, nil
}

func createDeviceConfig(directory string, cfg deviceConfig) error {
	if err := prepareDeviceStateDirectory(directory); err != nil {
		return err
	}
	file, err := os.CreateTemp(directory, ".device-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := json.NewEncoder(file).Encode(cfg); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Link(file.Name(), filepath.Join(directory, "device.json"))
}

func installDevice(args []string) error {
	flags := flag.NewFlagSet("install", flag.ContinueOnError)
	controller := flags.String("controller", "", "Controller origin")
	name := flags.String("name", "", "Optional machine display name")
	if err := flags.Parse(args); err != nil {
		return err
	}
	address, err := controllerURL(*controller)
	if err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected install argument")
	}
	if err := checkInstallPrivilege(); err != nil {
		return err
	}
	directory := deviceStateDirectory()
	cfg, err := readDeviceConfig(directory)
	if errors.Is(err, os.ErrNotExist) {
		if desktopPlatform == "macos" {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err = reconcileRetiredDesktopAccount(ctx, directory)
			cancel()
			if err != nil {
				return err
			}
		}
		err = createDeviceConfig(directory, newDeviceConfig(address.String(), strings.TrimSpace(*name)))
		if err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		cfg, err = readDeviceConfig(directory)
	}
	if err != nil {
		return err
	}
	if cfg.Controller != address.String() {
		return errors.New("this installation already belongs to " + cfg.Controller)
	}
	if err := installDeviceService(directory); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	client := devicechannel.New(*address, cfg.Credential)
	conn, state, err := connectDevice(ctx, client, cfg, nil)
	if err != nil {
		return err
	}
	_ = conn.Close()
	fmt.Println("Hitchlet device registered:", state.MachineID)
	return nil
}

func connectDevice(ctx context.Context, client devicechannel.Client, cfg deviceConfig, commands []string) (*devicechannel.Control, deviceState, error) {
	var state deviceState
	inventory, err := collectDeviceInventory(ctx)
	if err != nil {
		return nil, state, err
	}
	conn, err := client.OpenControl(ctx, "/v1/devices/connect")
	if err != nil {
		return nil, state, err
	}
	inventory.markControlPath(conn.LocalIP())
	state, err = deviceExchange(conn, deviceMessage{
		Type: "hello", Host: observeHost(ctx), Identity: cfg.Identity, Name: cfg.Name, Inventory: &inventory, Commands: commands,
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

type deviceCommandHandler func(context.Context, json.RawMessage) error

func readDeviceControl(ctx context.Context, conn *devicechannel.Control, commands map[string]deviceCommandHandler, states chan<- deviceState) error {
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

func serveConnection(serviceContext context.Context, cfg deviceConfig, directory string, vm *deviceVMRuntime, desktopSetup *sync.Mutex) error {
	address, err := controllerURL(cfg.Controller)
	if err != nil {
		return err
	}
	client := devicechannel.New(*address, cfg.Credential)
	commands := make(map[string]deviceCommandHandler)
	registerDevicePower(client, commands)
	registerDesktop(client, commands, desktopSetup, directory, cfg.Identity)
	maps.Copy(commands, dockerChannelHandlers(serviceContext, client, directory))
	runtimePrepared := make(chan struct{}, 1)
	registerVMEngineSetup(serviceContext, client, directory, commands, func() {
		select {
		case runtimePrepared <- struct{}{}:
		default:
		}
	})
	if vm != nil {
		vm.handlers(client, commands)
	}
	connectCtx, cancel := context.WithTimeout(serviceContext, 25*time.Second)
	conn, state, err := connectDevice(connectCtx, client, cfg, slices.Sorted(maps.Keys(commands)))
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
	engines := make(chan engineInventory, 1)
	go observeEngineChanges(ctx, engines)
	var engineReport *engineInventory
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
			message := deviceMessage{Type: "sync", Host: observeHost(ctx), Engines: engineReport}
			engineReport = nil
			if state.Profile != nil && !time.Now().Before(nextSampleAt) {
				message.Profile = sampleDeviceProfile(state.Profile.Revision)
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

// One cancellation function owns exactly one loaded VM worker, including failed reloads.
func startDeviceVMRuntime(ctx context.Context, directory string) (*deviceVMRuntime, func(), error) {
	vmContext, stopVM := context.WithCancel(ctx)
	vm, err := loadDeviceVMRuntime(vmContext, directory)
	closeVM := func() {
		stopVM()
		if vm != nil {
			vm.waitForWorker()
		}
	}
	return vm, closeVM, err
}

func runDeviceAgent(ctx context.Context, directory string) error {
	cfg, err := readDeviceConfig(directory)
	if err != nil {
		return err
	}
	vm, closeVM, err := startDeviceVMRuntime(ctx, directory)
	defer func() { closeVM() }()
	if err != nil {
		log.Printf("VM runtime configuration: %v", err)
	}
	var desktopSetup sync.Mutex
	for ctx.Err() == nil {
		err := serveConnection(ctx, cfg, directory, vm, &desktopSetup)
		if err == nil {
			closeVM()
			vm, closeVM, err = startDeviceVMRuntime(ctx, directory)
			if err == nil {
				continue
			}
		}
		if errors.Is(err, errDeviceRetired) {
			log.Print(err)
			if directory != deviceStateDirectory() {
				return nil
			}
			closeVM()
			if err := retireHostVMEngine(ctx, directory); err != nil {
				log.Printf("Managed VM engine kept for local reconciliation: %v", err)
				if errors.Is(err, errVMEngineRestartRequired) {
					return nil
				}
			}
			if err := removeDeviceFile(filepath.Join(directory, "vm-runtime.json")); err != nil {
				return fmt.Errorf("remove retired VM runtime configuration: %w", err)
			}
			if err := retireManagedDocker(ctx, directory); err != nil {
				return fmt.Errorf("remove managed Docker package: %w", err)
			}
			desktopSetup.Lock()
			desktopErr := retireDesktop(ctx, directory)
			if desktopErr == nil {
				desktopErr = removeManagedDesktopAccount(ctx, directory, cfg.Identity)
			}
			desktopSetup.Unlock()
			if errors.Is(desktopErr, errDesktopCleanupPending) {
				log.Print(desktopErr)
				desktopErr = nil
			}
			if desktopErr != nil {
				return fmt.Errorf("remove retired device desktop: %w", desktopErr)
			}
			if err := os.RemoveAll(filepath.Join(directory, "tools")); err != nil {
				return fmt.Errorf("remove retired device tools: %w", err)
			}
			if err := removeDeviceService(); err != nil {
				return fmt.Errorf("remove retired device service: %w", err)
			}
			return removeDeviceFile(filepath.Join(directory, "device.json"))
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

func runDeviceService(args []string) error {
	flags := flag.NewFlagSet("agent", flag.ContinueOnError)
	state := flags.String("state", deviceStateDirectory(), "Service state directory")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected agent argument")
	}
	ctx, stop := signal.NotifyContext(context.Background(), deviceStopSignals()...)
	defer stop()
	return runAsDeviceService(ctx, *state)
}

func runDeviceCommand(ctx context.Context, name string, args ...string) error {
	out, err := deviceCommandOutput(ctx, name, args...)
	if err != nil {
		return fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(out))
	}
	return nil
}
