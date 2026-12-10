package main

import (
	"context"
	"encoding/json"
	"fmt"
)

const windowsPowerShell = "powershell.exe"

func readNativeInventory(ctx context.Context, facts *deviceInventory) error {
	result, err := deviceCommandOutput(ctx, windowsPowerShell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'"
[pscustomobject]@{
  version = [string]$os.Caption
  cpu = [string]$cpu.Name
  memoryMiB = [uint64]($os.TotalVisibleMemorySize / 1024)
  diskMiB = [uint64]($disk.Size / 1MB)
  hyperV = [bool](Get-Service vmms -ErrorAction SilentlyContinue)
} | ConvertTo-Json -Compress
`)
	if err != nil {
		return fmt.Errorf("collect Windows inventory: %w", err)
	}
	var value struct {
		Version   string
		CPU       string
		MemoryMiB uint64
		DiskMiB   uint64
		HyperV    bool
	}
	if err := json.Unmarshal([]byte(result), &value); err != nil {
		return err
	}
	facts.Version = value.Version
	if value.CPU != "" {
		facts.CPU = value.CPU
	}
	facts.MemoryMiB = value.MemoryMiB
	facts.DiskMiB = value.DiskMiB
	if value.HyperV {
		facts.Backends = append(facts.Backends, "hyperv")
	}
	return nil
}
