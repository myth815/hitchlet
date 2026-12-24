//go:build !linux

package desktop

import "context"

// Retire removes the current device's Linux desktop unit and retained marker.
func Retire(context.Context, string, string) error { return nil }

func disableDesktop(context.Context, desktopRequest) desktopReceipt {
	return desktopReceipt{State: "unsupported"}
}
