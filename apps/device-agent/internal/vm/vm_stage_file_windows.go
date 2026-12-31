package vm

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

func privateVMStageFile(file *os.File) bool {
	var info windows.ByHandleFileInformation
	return windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &info) == nil &&
		info.NumberOfLinks == 1 &&
		info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) == 0
}

func lockVMStageFile(file *os.File) error {
	return windows.LockFileEx(windows.Handle(file.Fd()),
		windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &windows.Overlapped{})
}

func publishVMStageFile(root *os.Root, pending, final string, expected os.FileInfo) error {
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	name, err := windows.NewNTUnicodeString(pending)
	if err != nil {
		return err
	}
	object := windows.OBJECT_ATTRIBUTES{RootDirectory: windows.Handle(dir.Fd()), ObjectName: name}
	object.Length = uint32(unsafe.Sizeof(object))
	var handle windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&handle, windows.SYNCHRONIZE|windows.DELETE|windows.FILE_READ_ATTRIBUTES,
		&object, &status, nil, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_OPEN, windows.FILE_NON_DIRECTORY_FILE|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT,
		0, 0)
	if err != nil {
		return vmStageWindowsError(err)
	}
	file := os.NewFile(uintptr(handle), pending)
	defer file.Close()
	current, err := file.Stat()
	if err != nil {
		return err
	}
	if !current.Mode().IsRegular() || !os.SameFile(current, expected) || !privateVMStageFile(file) {
		return errVMStageInvalid
	}
	// FILE_RENAME_INFORMATION with ReplaceIfExists left zero. Both paths
	// resolve relative to the held native stage directory.
	info := struct {
		ReplaceIfExists uint32
		RootDirectory   windows.Handle
		FileNameLength  uint32
		FileName        [256]uint16
	}{RootDirectory: windows.Handle(dir.Fd())}
	target, err := windows.UTF16FromString(final)
	if err != nil || len(target) > len(info.FileName) {
		return errVMStageInvalid
	}
	copy(info.FileName[:], target)
	info.FileNameLength = uint32((len(target) - 1) * 2)
	err = windows.NtSetInformationFile(handle, &status, (*byte)(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)), windows.FileRenameInformation)
	return vmStageWindowsError(err)
}

func vmStageWindowsError(err error) error {
	if status, ok := err.(windows.NTStatus); ok {
		return status.Errno()
	}
	return err
}
