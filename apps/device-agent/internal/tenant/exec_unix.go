//go:build !windows

package tenant

import (
	"os"
	"os/exec"
	"syscall"
)

func execute(command string, args []string) error {
	path, err := exec.LookPath(command)
	if err != nil {
		return err
	}
	return syscall.Exec(path, args, os.Environ())
}
