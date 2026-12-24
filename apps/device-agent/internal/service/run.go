package service

import (
	"context"
	"errors"
	"flag"
	"os/signal"
)

// AgentRunner runs the device agent for a state directory.
type AgentRunner func(context.Context, string) error

// RunAsService parses `agent [--state <directory>]`, installs signal handling, and runs the supplied Agent callback
// (directly on Unix/non-service mode or under the Windows SCM when active).
func RunAsService(args []string, run AgentRunner) error {
	flags := flag.NewFlagSet("agent", flag.ContinueOnError)
	state := flags.String("state", StateDirectory(), "Service state directory")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected agent argument")
	}
	ctx, stop := signal.NotifyContext(context.Background(), StopSignals()...)
	defer stop()
	return runAsDeviceService(ctx, *state, run)
}
