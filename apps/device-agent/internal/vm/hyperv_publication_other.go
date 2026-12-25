//go:build !windows

package vm

import (
	"errors"
	"io"
)

func CaptureWindowsTemplate(io.Writer, []string) error {
	return errors.New("template capture requires a Windows Hyper-V device")
}

func PrewarmToolDisk(io.Writer, []string) error {
	return errors.New("tool VHDX prewarm requires a Windows Hyper-V device")
}
