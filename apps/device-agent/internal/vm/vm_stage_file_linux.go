package vm

import "golang.org/x/sys/unix"

func renameVMStageFile(dir int, pending, final string) error {
	return unix.Renameat2(dir, pending, dir, final, unix.RENAME_NOREPLACE)
}
