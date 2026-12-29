//go:build !darwin && !windows

package vm

import "context"

func ObserveEngine(context.Context) (string, error) { return "", nil }
