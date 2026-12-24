//go:build !linux

package desktop

import "context"

// Retire removes all retained Linux desktop units for the state directory.
func Retire(context.Context, string) error { return nil }

func disableDesktop(context.Context, desktopRequest) desktopReceipt {
	return desktopReceipt{State: "unsupported"}
}
