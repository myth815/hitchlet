package tenant

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// CommandExit carries the exit status of a launched tool program.
type CommandExit int

func (e CommandExit) Error() string { return fmt.Sprintf("tool exited with status %d", e) }

type toolReferences []string

func (t *toolReferences) String() string { return strings.Join(*t, ",") }
func (t *toolReferences) Set(value string) error {
	*t = append(*t, value)
	return nil
}

// StartWorkload mounts the required startup tools and replaces the process with the workload.
func StartWorkload(args []string) error {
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

// RunTool executes the active tool entry point reported by Runtime.
func RunTool(args []string) error {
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

// Action performs one tenant Runtime tool action and prints a confirmed mount path.
func Action(out io.Writer, action string, args []string) error {
	const arguments = "<tool[@version]>"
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
}

// Environment prints the active tool environment as JSON.
func Environment(out io.Writer, args []string) error {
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
}
