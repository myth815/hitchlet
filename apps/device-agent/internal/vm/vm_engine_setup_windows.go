package vm

import (
	"context"
	"encoding/json"
	"fmt"
	"runtime"
	"strconv"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const platformVMEngine = "hyperv"
const windowsPowerShell = "powershell.exe"

const hyperVFeatureFunctions = `
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$windows = Get-CimInstance -ClassName Win32_OperatingSystem
$onWindowsServer = $windows.ProductType -in @(2, 3)

function Get-HitchletHyperVState {
  if (-not $onWindowsServer) {
    return (Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All).State.ToString()
  }
  $role = Get-WindowsFeature -Name Hyper-V
  if ($role.Installed) { return 'Enabled' }
  switch ($role.InstallState) {
    'Available' { return 'Disabled' }
    'Removed' { return 'DisabledWithPayloadRemoved' }
  }
  return 'Unavailable'
}

function Test-HitchletHyperVPowerShellInstalled {
  $feature = Get-WindowsFeature -Name Hyper-V-PowerShell
  return [bool]$feature.Installed
}
`

const hyperVFeatureState = hyperVFeatureFunctions + `Get-HitchletHyperVState`

const hyperVPreparation = hyperVFeatureFunctions + `
$state = Get-HitchletHyperVState
$managePowerShell = $onWindowsServer -and $state -in @('Disabled', 'DisabledWithPayloadRemoved') -and -not (Test-HitchletHyperVPowerShellInstalled)
$bootedAt = if ($onWindowsServer) { $windows.LastBootUpTime.ToUniversalTime().ToString('o') } else { '' }
@{state = $state; managePowerShell = $managePowerShell; bootedAt = $bootedAt} | ConvertTo-Json -Compress
`

const hyperVEnable = hyperVFeatureFunctions + `
if ($onWindowsServer) {
  $result = Install-WindowsFeature -Name Hyper-V, Hyper-V-PowerShell
  if (-not $result.Success) { throw 'Hyper-V role installation failed' }
  return ($result.RestartNeeded -eq 'Yes').ToString()
}
$result = Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart
$result.RestartNeeded.ToString()
`

const hyperVDisable = hyperVFeatureFunctions + `
$state = Get-HitchletHyperVState
$hasManagedPowerShell = $onWindowsServer -and $managePowerShell -and (Test-HitchletHyperVPowerShellInstalled)
if ($state -eq 'DisablePending') { 'restart_required'; return }
if ($state -in @('Disabled', 'DisabledWithPayloadRemoved')) {
  if ((Get-Service vmms -ErrorAction SilentlyContinue) -and
      (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')) {
    'restart_required'; return
  }
  if (-not $hasManagedPowerShell) { 'removed'; return }
} elseif ($state -eq 'Enabled') {
  if (@(Get-VM).Count -gt 0 -or @(Get-VMSwitch | Where-Object { $onWindowsServer -or $_.Name -ne 'Default Switch' }).Count -gt 0) {
    'retained'; return
  }
  if ($onWindowsServer -and (Get-WindowsFeature -Name Containers -ErrorAction SilentlyContinue).Installed) {
    'retained'; return
  }
  foreach ($name in @('VirtualMachinePlatform', 'HypervisorPlatform', 'Containers-DisposableClientVM', 'Containers')) {
    $shared = Get-WindowsOptionalFeature -Online -FeatureName $name -ErrorAction SilentlyContinue
    if ($shared -and $shared.State.ToString() -in @('Enabled','EnablePending')) { 'retained'; return }
  }
} else {
  'retained'; return
}
if ($onWindowsServer) {
  $features = @()
  if ($state -eq 'Enabled') { $features += 'Hyper-V' }
  if ($hasManagedPowerShell) { $features += 'Hyper-V-PowerShell' }
  $result = Uninstall-WindowsFeature -Name $features
  if (-not $result.Success) { throw 'Hyper-V role removal failed' }
  if ($result.RestartNeeded -eq 'Yes') { 'restart_required'; return }
  if ((Get-HitchletHyperVState) -in @('Disabled', 'DisabledWithPayloadRemoved') -and
      (-not $hasManagedPowerShell -or -not (Test-HitchletHyperVPowerShellInstalled))) {
    'removed'; return
  }
} else {
  $result = Disable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -NoRestart
  if ($result.RestartNeeded) { 'restart_required'; return }
  if ((Get-HitchletHyperVState) -eq 'Disabled') { 'removed'; return }
}
'restart_required'
`

func windowsHyperVCommand(ctx context.Context, script string) (string, error) {
	return service.CommandOutput(ctx, windowsPowerShell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script)
}

func preparePlatformVMEngine(ctx context.Context, directory string, request vmEngineSetup) (vmEngineSetupReceipt, error) {
	if runtime.GOARCH != "amd64" {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
	}
	var feature struct {
		State            string `json:"state"`
		ManagePowerShell bool   `json:"managePowerShell"`
		BootedAt         string `json:"bootedAt"`
	}
	initial, err := windowsHyperVCommand(ctx, hyperVPreparation)
	if err != nil {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
	}
	if err := json.Unmarshal([]byte(initial), &feature); err != nil {
		return vmEngineSetupReceipt{}, fmt.Errorf("read Hyper-V feature state: %w", err)
	}
	state := feature.State
	ownership := "attached"
	managed, err := vmEngineInstall(directory)
	if err != nil {
		return vmEngineSetupReceipt{}, err
	}
	if managed != nil {
		ownership = "managed"
		if managed.HyperVRestartBoot != "" && managed.HyperVRestartBoot == feature.BootedAt {
			return vmEngineSetupReceipt{Phase: "restart_required", Ownership: ownership}, nil
		}
	}
	if state == "Disabled" || state == "DisabledWithPayloadRemoved" {
		if managed == nil {
			managed = &vmEngineInstallRecord{
				OperationID: request.OperationID, ManagedHyperVPowerShell: feature.ManagePowerShell,
			}
			if err := writeVMEngineInstall(directory, *managed); err != nil {
				return vmEngineSetupReceipt{}, err
			}
		}
		ownership = "managed"
		restart, err := windowsHyperVCommand(ctx, hyperVEnable)
		if err != nil {
			return vmEngineSetupReceipt{}, err
		}
		if strings.EqualFold(restart, "true") {
			if feature.BootedAt != "" {
				managed.HyperVRestartBoot = feature.BootedAt
				if err := writeVMEngineInstall(directory, *managed); err != nil {
					return vmEngineSetupReceipt{}, err
				}
			}
			return vmEngineSetupReceipt{Phase: "restart_required", Ownership: ownership}, nil
		}
		state, err = windowsHyperVCommand(ctx, hyperVFeatureState)
		if err != nil {
			return vmEngineSetupReceipt{}, err
		}
	}
	if state == "EnablePending" {
		return vmEngineSetupReceipt{Phase: "restart_required", Ownership: ownership}, nil
	}
	if state != "Enabled" {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
	}
	if _, err := windowsHyperVCommand(ctx, `$ErrorActionPreference = 'Stop'; Get-VMHost | Out-Null`); err != nil {
		// A role can report installed before its service starts on the next boot.
		pending, pendingErr := windowsHyperVCommand(ctx, `Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending'`)
		if pendingErr == nil && strings.EqualFold(pending, "true") {
			return vmEngineSetupReceipt{Phase: "restart_required", Ownership: ownership}, nil
		}
		return vmEngineSetupReceipt{}, err
	}
	return vmEngineSetupReceipt{Phase: "ready", Ownership: ownership}, nil
}

func retirePlatformVMEngine(ctx context.Context, directory, _ string) (string, error) {
	managed, err := vmEngineInstall(directory)
	if err != nil {
		return "", err
	}
	managedPowerShell := managed != nil && managed.ManagedHyperVPowerShell
	result, err := windowsHyperVCommand(ctx, "$managePowerShell = $"+strconv.FormatBool(managedPowerShell)+"\n"+hyperVDisable)
	if err != nil {
		return "", err
	}
	switch result {
	case "removed", "retained", "restart_required":
		return result, nil
	default:
		return "", fmt.Errorf("invalid Hyper-V removal result")
	}
}
