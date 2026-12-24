//go:build !linux

package tenant

import "errors"

func LaunchTool([]string) error {
	return errors.New("Runtime tool entries are currently available on Linux")
}
