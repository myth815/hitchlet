package service

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type InstallCallbacks struct {
	// Prepare runs only when no device config exists yet (used for macOS retired desktop-account reconciliation).
	Prepare func(context.Context, string) error
}

func Install(args []string, callbacks InstallCallbacks) error {
	if runtime.GOOS == "windows" && len(args) == 1 && args[0] == "--ssh" {
		var err error
		args, err = sshArguments(os.Stdin)
		if err != nil {
			return err
		}
	}
	return install(args, callbacks, StateDirectory(), CheckInstallPrivilege, installDeviceService)
}

// Windows SSH sends the original install arguments on stdin so display names
// never pass through the quoting rules of the login shell.
func sshArguments(input io.Reader) ([]string, error) {
	var request struct {
		Args   []string `json:"args"`
		Digest string   `json:"digest"`
	}
	if err := json.NewDecoder(io.LimitReader(input, 4096)).Decode(&request); err != nil {
		return nil, err
	}
	path, err := os.Executable()
	if err != nil {
		return nil, err
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return nil, err
	}
	if fmt.Sprintf("%x", hash.Sum(nil)) != request.Digest {
		return nil, errors.New("SSH installer digest mismatch")
	}
	return request.Args, nil
}

func install(args []string, callbacks InstallCallbacks, directory string, checkPrivilege func() error, installService func(string) error) error {
	flags := flag.NewFlagSet("install", flag.ContinueOnError)
	controller := flags.String("controller", "", "Controller origin")
	owner := flags.String("installation-id", "", "Controller installation ID for an SSH-deployed listener")
	insecureWS := flags.Bool("insecure-ws", false, "Use a development Controller explicitly configured for WS")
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
			*controller != "" || *listen == "" || *insecureWS {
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
		if *listen != "" {
			return errors.New("--listen requires --installation-id")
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
	created := false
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
		if *insecureWS {
			cfg.useInsecureWS()
		}
		cfg.InstallationID = *owner
		err = CreateConfig(directory, cfg)
		created = err == nil
		if err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		cfg, err = readIdentity(directory)
	}
	if err != nil {
		return err
	}
	if cfg.Controller != controllerAddress || cfg.InstallationID != *owner || cfg.InsecureWS != *insecureWS {
		return errors.New("this installation already belongs to a different Controller")
	}
	var interpreter string
	if runtime.GOOS == "windows" {
		interpreter = findPowerShell(directory)
	}
	needsPowerShell := runtime.GOOS == "windows" && interpreter == ""
	// Failed first-time preparation must not leave a device bound to this
	// Controller. A reinstall retains the previously installed identity.
	if needsPowerShell && created {
		defer func() {
			if needsPowerShell {
				_ = RemoveTrust(directory)
				_ = RemoveFile(filepath.Join(directory, "device.json"))
			}
		}()
	}
	if *owner != "" {
		request, err := RequestCertificate(directory, cfg.Identity)
		if err != nil {
			return err
		}
		if err := json.NewEncoder(os.Stdout).Encode(struct {
			CertificateRequest
			PowerShell bool `json:"powerShell,omitempty"`
		}{request, needsPowerShell}); err != nil {
			return err
		}
		var trust Trust
		if err := json.NewDecoder(io.LimitReader(os.Stdin, 32768)).Decode(&trust); err != nil {
			return err
		}
		if _, err := InstallTrust(directory, cfg, trust, hostname); err != nil {
			return err
		}
	}
	if needsPowerShell {
		if err := preparePowerShell(directory, controllerAddress); err != nil {
			return fmt.Errorf("prepare PowerShell 7: %w", err)
		}
		interpreter = managedPowerShell(directory)
	}
	if runtime.GOOS == "windows" {
		if err := savePowerShell(directory, interpreter); err != nil {
			return err
		}
		needsPowerShell = false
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
