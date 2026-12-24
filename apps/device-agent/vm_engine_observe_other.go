//go:build !darwin && !windows

package main

import "context"

func observeVMEngine(context.Context) string { return "" }
