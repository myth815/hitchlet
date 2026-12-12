//go:build !linux

package main

import "context"

func retireDesktop(context.Context, string) error { return nil }

func disableDesktop(context.Context, desktopRequest) desktopReceipt {
	return desktopReceipt{State: "unsupported"}
}
