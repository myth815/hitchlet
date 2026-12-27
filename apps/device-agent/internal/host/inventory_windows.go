package host

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
	"golang.org/x/sys/windows"
)

func readNativeInventory(ctx context.Context, facts *DeviceInventory) error {
	result, err := commandOutput(ctx, service.WindowsPowerShell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'"
[pscustomobject]@{
  version = [string]$os.Caption
  bootedAt = $os.LastBootUpTime.ToUniversalTime().ToString('o')
  cpu = [string]$cpu.Name
  memoryMiB = [uint64][math]::Floor($os.TotalVisibleMemorySize / 1024)
  diskMiB = [uint64][math]::Floor($disk.Size / 1MB)
} | ConvertTo-Json -Compress
`)
	if err != nil {
		return fmt.Errorf("collect Windows inventory: %w", err)
	}
	var value struct {
		Version   string
		BootedAt  string
		CPU       string
		MemoryMiB uint64
		DiskMiB   uint64
	}
	if err := json.Unmarshal([]byte(result), &value); err != nil {
		return err
	}
	facts.Version = value.Version
	if id := bootIdentityFromTime(value.BootedAt); id != "" {
		windowsBootID.Store(&id)
	}
	if value.CPU != "" {
		facts.CPU = value.CPU
	}
	// Host capacity uses active processors across all Windows processor groups.
	if logicalCPU := windows.GetActiveProcessorCount(windows.ALL_PROCESSOR_GROUPS); logicalCPU > 0 {
		facts.LogicalCPU = int(logicalCPU)
	}
	facts.MemoryMiB = value.MemoryMiB
	facts.DiskMiB = value.DiskMiB

	return nil
}
