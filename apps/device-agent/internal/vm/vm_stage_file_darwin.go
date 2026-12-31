package vm

import "golang.org/x/sys/unix"

func renameVMStageFile(dir int, pending, final string) error {
	return unix.RenameatxNp(dir, pending, dir, final, unix.RENAME_EXCL)
}
