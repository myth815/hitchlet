package tenant

import (
	"os"
	"os/exec"
)

func execute(command string, args []string) error {
	child := exec.Command(command, args[1:]...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	err := child.Run()
	if exited, ok := err.(*exec.ExitError); ok {
		os.Exit(exited.ExitCode())
	}
	return err
}
