package tenant

import (
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
)

func LaunchTool(args []string) error {
	if len(args) < 4 || args[3] != "--" ||
		!filepath.IsAbs(args[0]) || !filepath.IsAbs(args[1]) || !filepath.IsAbs(args[2]) {
		return errors.New("invalid Runtime tool entry")
	}
	lock, err := os.Open(args[0])
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_SH); err != nil {
		return err
	}
	if _, err := os.Stat(args[1]); err != nil {
		return errors.New("tool_not_active")
	}
	// Keep the lease while the program runs. Its descendants can inherit the
	// same lease even when the original launcher has already exited.
	program := exec.Command(args[2], args[4:]...)
	program.Stdin, program.Stdout, program.Stderr = os.Stdin, os.Stdout, os.Stderr
	inherited, err := inheritedToolFiles()
	if err != nil {
		return err
	}
	program.ExtraFiles = append(inherited, lock)
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT)
	defer signal.Stop(signals)
	err = program.Start()
	// Transfer inherited descriptors to the program at their original numbers.
	// The supervisor should not keep the caller's IPC or other channels open.
	for _, file := range inherited {
		if file != nil {
			_ = file.Close()
		}
	}
	if err != nil {
		return err
	}
	done := make(chan struct{})
	defer close(done)
	go func() {
		for {
			select {
			case sig := <-signals:
				_ = program.Process.Signal(sig)
			case <-done:
				return
			}
		}
	}()
	err = program.Wait()
	var exited *exec.ExitError
	if errors.As(err, &exited) {
		if status, ok := exited.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return CommandExit(128 + int(status.Signal()))
		}
		return CommandExit(exited.ExitCode())
	}
	return err
}

func inheritedToolFiles() ([]*os.File, error) {
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return nil, err
	}
	var files []*os.File
	for _, entry := range entries {
		fd, err := strconv.Atoi(entry.Name())
		if err != nil || fd < 3 {
			continue
		}
		flags, _, code := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0)
		if code == syscall.EBADF || flags&syscall.FD_CLOEXEC != 0 {
			continue
		}
		if code != 0 {
			return nil, code
		}
		for len(files) <= fd-3 {
			files = append(files, nil)
		}
		files[fd-3] = os.NewFile(uintptr(fd), "inherited-tool-fd")
	}
	return files, nil
}
