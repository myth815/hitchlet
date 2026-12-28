package service

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

type InstallCallbacks struct {
	// Prepare runs only when no device config exists yet (used for macOS retired desktop-account reconciliation).
	Prepare func(context.Context, string) error
}

func Install(args []string, callbacks InstallCallbacks) error {
	return install(args, callbacks, StateDirectory(), CheckInstallPrivilege, installDeviceService)
}

func install(args []string, callbacks InstallCallbacks, directory string, checkPrivilege func() error, installService func(string) error) error {
	flags := flag.NewFlagSet("install", flag.ContinueOnError)
	controller := flags.String("controller", "", "Controller origin")
	owner := flags.String("installation-id", "", "Controller installation ID for an SSH-deployed listener")
	managed := flags.Bool("managed", false, "Use the Controller’s internal management channel")
	origin := flags.String("origin", "", "HTTPS address used by the Controller to reach this listener")
	name := flags.String("name", "", "Optional machine display name")
	listen := flags.String("listen", "", "Accept Controller connections on host:port (default: connect to Controller)")
	if err := flags.Parse(args); err != nil {
		return err
	}
	var controllerAddress, hostname string
	if *owner != "" {
		endpoint, err := ControllerURL(*origin)
		if err != nil || endpoint.Scheme != "https" || !installationID.MatchString(*owner) ||
			*controller != "" || *listen == "" {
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
		if *listen != "" || (*managed && address.Scheme != "https") {
			return errors.New("managed registration requires an HTTPS Controller address")
		}
		controllerAddress = address.String()
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected install argument")
	}
	var listener *Listener
	if *listen != "" {
		listener = &Listener{Address: *listen}
		if err := listener.validate(); err != nil {
			return err
		}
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
		cfg = newConfig(controllerAddress, strings.TrimSpace(*name), *managed || *owner != "")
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
	if cfg.Controller != controllerAddress || cfg.InstallationID != *owner || cfg.Managed != (*managed || *owner != "") {
		return errors.New("this installation already belongs to a different Controller")
	}
	if *owner != "" {
		request, err := RequestCertificate(directory, cfg.Identity)
		if err != nil {
			return err
		}
		if err := json.NewEncoder(os.Stdout).Encode(request); err != nil {
			return err
		}
		var trust Trust
		if err := json.NewDecoder(io.LimitReader(os.Stdin, 32768)).Decode(&trust); err != nil {
			return err
		}
		if err := InstallTrust(directory, cfg, trust, hostname); err != nil {
			return err
		}
	}
	if err := saveListener(directory, cfg.Identity, listener); err != nil {
		return err
	}
	if err := RemoveFile(RegistrationPath(directory)); err != nil {
		return err
	}
	if err := installService(directory); err != nil {
		return err
	}
	if listener != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	machineID, err := waitForRegistration(ctx, directory, cfg.Identity)
	if err != nil {
		return err
	}
	fmt.Println("Hitchlet device registered:", machineID)
	return nil
}
