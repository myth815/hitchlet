package service

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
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
	flags := flag.NewFlagSet("install", flag.ContinueOnError)
	controller := flags.String("controller", "", "Controller origin")
	name := flags.String("name", "", "Optional machine display name")
	if err := flags.Parse(args); err != nil {
		return err
	}
	address, err := ControllerURL(*controller)
	if err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected install argument")
	}
	if err := CheckInstallPrivilege(); err != nil {
		return err
	}
	directory := StateDirectory()
	cfg, err := ReadConfig(directory)
	if errors.Is(err, os.ErrNotExist) {
		if callbacks.Prepare != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err = callbacks.Prepare(ctx, directory)
			cancel()
			if err != nil {
				return err
			}
		}
		err = CreateConfig(directory, NewConfig(address.String(), strings.TrimSpace(*name)))
		if err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		cfg, err = ReadConfig(directory)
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
