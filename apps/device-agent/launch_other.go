//go:build !linux

package main

import "errors"

func launchTool([]string) error {
	return errors.New("Runtime tool entries are currently available on Linux")
}
