package service

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type InstallCallbacks struct {
	// Prepare runs only when no device config exists yet (used for macOS retired desktop-account reconciliation).
	Prepare func(context.Context, string) error
	// Register connects the newly configured device to the Controller and returns the registered machine ID.
	Register func(context.Context, Config) (string, error)
}

func Install(args []string, callbacks InstallCallbacks) error {
	return install(args, callbacks, StateDirectory(), CheckInstallPrivilege, installDeviceService)
}

func install(args []string, callbacks InstallCallbacks, directory string, checkPrivilege func() error, installService func(string) error) error {
	flags := flag.NewFlagSet("install", flag.ContinueOnError)
	controller := flags.String("controller", "", "Controller origin")
	owner := flags.String("installation-id", "", "Controller installation ID for an SSH-deployed listener")
	origin := flags.String("origin", "", "HTTPS address used by the Controller to reach this listener")
	name := flags.String("name", "", "Optional machine display name")
	listen := flags.String("listen", "", "Accept Controller connections on host:port (default: connect to Controller)")
	cert := flags.String("tls-cert", "", "Device listener TLS certificate file")
	key := flags.String("tls-key", "", "Device listener TLS key file")
	if err := flags.Parse(args); err != nil {
		return err
	}
	var controllerAddress, hostname string
	if *owner != "" {
		endpoint, err := ControllerURL(*origin)
		if err != nil || endpoint.Scheme != "https" || !installationID.MatchString(*owner) ||
			*controller != "" || *listen == "" || *cert != "" || *key != "" {
			return errors.New("managed installation requires --installation-id, --listen and an HTTPS --origin")
		}
		hostname = endpoint.Hostname()
	} else {
		address, err := ControllerURL(*controller)
		if err != nil {
			return err
		}
		if *origin != "" {
			return errors.New("--origin requires --installation-id")
		}
		controllerAddress = address.String()
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected install argument")
	}
	var listener *Listener
	if *listen != "" {
		listener = &Listener{Address: *listen, Certificate: *cert, Key: *key}
		if err := listener.validate(); err != nil {
			return err
		}
		if *cert != "" {
			var err error
			if listener.Certificate, err = filepath.Abs(*cert); err != nil {
				return err
			}
			if listener.Key, err = filepath.Abs(*key); err != nil {
				return err
			}
			if _, err := tls.LoadX509KeyPair(listener.Certificate, listener.Key); err != nil {
				return fmt.Errorf("device listener TLS: %w", err)
			}
		}
	} else if *key != "" || *cert != "" {
		return errors.New("TLS listener files require --listen")
	}
	if err := checkPrivilege(); err != nil {
		return err
	}
	cfg, err := readIdentity(directory)
	if errors.Is(err, os.ErrNotExist) {
		if callbacks.Prepare != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err = callbacks.Prepare(ctx, directory)
			cancel()
			if err != nil {
				return err
			}
		}
		cfg = NewConfig(controllerAddress, strings.TrimSpace(*name))
		cfg.InstallationID = *owner
		err = CreateConfig(directory, cfg)
		if err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		cfg, err = readIdentity(directory)
	}
	if err != nil {
		return err
	}
	if cfg.Controller != controllerAddress || cfg.InstallationID != *owner {
		return errors.New("this installation already belongs to a different Controller")
	}
	if *owner != "" {
		if err := prepareListenerCertificate(directory, hostname, listener); err != nil {
			return err
		}
	}
	if err := saveListener(directory, cfg.Identity, listener); err != nil {
		return err
	}
	if err := installService(directory); err != nil {
		return err
	}
	if listener != nil {
		fmt.Printf("Device %s configured for Controller connections at %s. Installed executable: %s. Run its connection --origin <reachable-device-url> command to export the declaration. Enrollment completes on first hello.\n", cfg.Identity, listener.Address, installedDevicePath())
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	if callbacks.Register == nil {
		return errors.New("device registration callback is not configured")
	}
	machineID, err := callbacks.Register(ctx, cfg)
	if err != nil {
		return err
	}
	fmt.Println("Hitchlet device registered:", machineID)
	return nil
}
