package vm

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ProcThreadAttributeValue(ProcThreadAttributeJobList, FALSE, TRUE, FALSE).
const procThreadAttributeJobList = 0x0002000D

// runRoleProbe starts a read-only native probe in its own Job Object. Closing the
// job also stops descendants that inherited stdout so they cannot hold up exit.
func runRoleProbe(ctx context.Context, executable string, args ...string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	path, err := exec.LookPath(executable)
	if err != nil {
		return "", err
	}
	application, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	command, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(append([]string{path}, args...)))
	if err != nil {
		return "", err
	}

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return "", err
	}
	closeJob := sync.OnceFunc(func() { _ = windows.CloseHandle(job) })
	defer closeJob()
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return "", err
	}

	input, err := os.Open(os.DevNull)
	if err != nil {
		return "", err
	}
	defer input.Close()
	reader, writer, err := os.Pipe()
	if err != nil {
		return "", err
	}
	defer reader.Close()
	defer writer.Close()
	handles := [...]windows.Handle{windows.Handle(input.Fd()), windows.Handle(writer.Fd())}
	for _, handle := range handles {
		if err := windows.SetHandleInformation(handle, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT); err != nil {
			return "", err
		}
	}

	attributes, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return "", err
	}
	defer attributes.Delete()
	if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), unsafe.Sizeof(handles)); err != nil {
		return "", err
	}
	if err := attributes.Update(procThreadAttributeJobList, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return "", err
	}

	startup := windows.StartupInfoEx{
		StartupInfo: windows.StartupInfo{
			Cb:        uint32(unsafe.Sizeof(windows.StartupInfoEx{})),
			Flags:     windows.STARTF_USESTDHANDLES,
			StdInput:  handles[0],
			StdOutput: handles[1],
			StdErr:    handles[1],
		},
		ProcThreadAttributeList: attributes.List(),
	}
	var process windows.ProcessInformation
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := windows.CreateProcess(application, command, nil, nil, true,
		windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_NO_WINDOW, nil, nil, &startup.StartupInfo, &process); err != nil {
		return "", err
	}
	defer windows.CloseHandle(process.Process)
	_ = windows.CloseHandle(process.Thread)
	_ = writer.Close()
	stopCancellation := context.AfterFunc(ctx, closeJob)
	defer stopCancellation()

	type output struct {
		bytes []byte
		err   error
	}
	read := make(chan output, 1)
	go func() {
		data, err := io.ReadAll(reader)
		read <- output{data, err}
	}()
	_, waitErr := windows.WaitForSingleObject(process.Process, windows.INFINITE)
	closeJob()
	result := <-read
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if waitErr != nil {
		return "", waitErr
	}
	var exitCode uint32
	if err := windows.GetExitCodeProcess(process.Process, &exitCode); err != nil {
		return "", err
	}
	if exitCode != 0 {
		return "", fmt.Errorf("native Hyper-V probe exited with status %d", exitCode)
	}
	return string(result.bytes), result.err
}
