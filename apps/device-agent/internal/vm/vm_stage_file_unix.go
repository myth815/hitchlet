//go:build darwin || linux

package vm

import (
	"os"

	"golang.org/x/sys/unix"
)

func privateVMStageFile(file *os.File) bool {
	var info unix.Stat_t
	return unix.Fstat(int(file.Fd()), &info) == nil && info.Mode&unix.S_IFMT == unix.S_IFREG &&
		info.Nlink == 1 && info.Uid == uint32(os.Geteuid()) && info.Mode&0o077 == 0
}

func lockVMStageFile(file *os.File) error {
	return unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB)
}

func publishVMStageFile(root *os.Root, pending, final string, _ os.FileInfo) error {
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	return renameVMStageFile(int(dir.Fd()), pending, final)
}
