package service

// WindowsPowerShell locates the single interpreter used by Windows management.
func WindowsPowerShell() string {
	return powerShellPath(StateDirectory())
}
