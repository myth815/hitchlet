package main

import (
	"os"
	"os/exec"
)

func execute(command string, args []string) error {
	child := exec.Command(command, args[1:]...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err, ok := child.Run().(*exec.ExitError); ok {
		os.Exit(err.ExitCode())
	} else {
		return err
	}
	return nil
}
