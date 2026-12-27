package service

import (
	"os"
	"path/filepath"
)

// WindowsPowerShell locates the single interpreter used by Windows management.
func WindowsPowerShell() string {
	if path := os.Getenv("HITCHLET_PWSH_PATH"); path != "" {
		return path
	}
	programFiles := os.Getenv("ProgramFiles")
	if programFiles == "" {
		programFiles = `C:\Program Files`
	}
	return filepath.Join(programFiles, "PowerShell", "7", "pwsh.exe")
}
