package service

import "os"

// WindowsPowerShell locates the single interpreter used by Windows management.
func WindowsPowerShell() string {
	if path := os.Getenv("HITCHLET_PWSH_PATH"); path != "" {
		return path
	}
	if path, err := selectedPowerShell(StateDirectory()); err == nil {
		return path
	}
	return findPowerShell(StateDirectory())
}
