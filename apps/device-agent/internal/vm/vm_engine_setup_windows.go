package vm

import (
	"context"
	"fmt"
	"runtime"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const platformVMEngine = "hyperv"
const windowsPowerShell = "powershell.exe"

func preparePlatformVMEngine(ctx context.Context, directory string, request vmEngineSetup) (vmEngineSetupReceipt, error) {
	if runtime.GOARCH != "amd64" {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
	}
	powershell := func(script string) (string, error) {
		return service.CommandOutput(ctx, windowsPowerShell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script)
	}
	feature := `$ErrorActionPreference = 'Stop'; (Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All).State.ToString()`
	state, err := powershell(feature)
	if err != nil {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
	}
	state = strings.TrimSpace(state)
	ownership := "attached"
	managed, err := vmEngineInstall(directory)
	if err != nil {
		return vmEngineSetupReceipt{}, err
	}
	if managed != nil {
		ownership = "managed"
	}
	if state == "Disabled" || state == "DisabledWithPayloadRemoved" {
		if err := recordVMEngineInstall(directory, request.OperationID, ""); err != nil {
			return vmEngineSetupReceipt{}, err
		}
		ownership = "managed"
		restart, err := powershell(`$ErrorActionPreference = 'Stop'; $WarningPreference = 'SilentlyContinue'; $ProgressPreference = 'SilentlyContinue'; $result = Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart; $result.RestartNeeded.ToString()`)
		if err != nil {
			return vmEngineSetupReceipt{}, err
		}
		if strings.EqualFold(strings.TrimSpace(restart), "true") {
			return vmEngineSetupReceipt{Phase: "restart_required", Ownership: ownership}, nil
		}
		state, err = powershell(feature)
		if err != nil {
			return vmEngineSetupReceipt{}, err
		}
		state = strings.TrimSpace(state)
	}
	if state == "EnablePending" {
		return vmEngineSetupReceipt{Phase: "restart_required", Ownership: ownership}, nil
	}
	if state != "Enabled" {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
	}
	if _, err := powershell(`$ErrorActionPreference = 'Stop'; Get-VMHost | Out-Null`); err != nil {
		// Servicing can already say Enabled while Hyper-V's module and service
		// are still pending activation at the next Windows boot.
		pending, pendingErr := powershell(`Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending'`)
		if pendingErr == nil && strings.EqualFold(strings.TrimSpace(pending), "true") {
			return vmEngineSetupReceipt{Phase: "restart_required", Ownership: ownership}, nil
		}
		return vmEngineSetupReceipt{}, err
	}
	return vmEngineSetupReceipt{Phase: "ready", Ownership: ownership}, nil
}

func retirePlatformVMEngine(ctx context.Context, _, _ string) (string, error) {
	result, err := service.CommandOutput(ctx, windowsPowerShell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
$feature = 'Microsoft-Hyper-V-All'
$state = (Get-WindowsOptionalFeature -Online -FeatureName $feature).State.ToString()
if ($state -in @('Disabled','DisabledWithPayloadRemoved')) {
  if ((Get-Service vmms -ErrorAction SilentlyContinue) -and
      (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')) {
    'restart_required'; return
  }
  'removed'; return
}
if ($state -eq 'DisablePending') { 'restart_required'; return }
if ($state -ne 'Enabled') { 'retained'; return }
# Keep the shared role if any VM, manually created switch or Windows virtualization workload still uses it.
if (@(Get-VM).Count -gt 0 -or @(Get-VMSwitch | Where-Object Name -ne 'Default Switch').Count -gt 0) { 'retained'; return }
foreach ($name in @('VirtualMachinePlatform', 'HypervisorPlatform', 'Containers-DisposableClientVM', 'Containers')) {
  $shared = Get-WindowsOptionalFeature -Online -FeatureName $name -ErrorAction SilentlyContinue
  if ($shared -and $shared.State.ToString() -in @('Enabled','EnablePending')) { 'retained'; return }
}
$result = Disable-WindowsOptionalFeature -Online -FeatureName $feature -NoRestart
if ($result.RestartNeeded) { 'restart_required'; return }
if ((Get-WindowsOptionalFeature -Online -FeatureName $feature).State.ToString() -eq 'Disabled') { 'removed'; return }
'restart_required'
`)
	if err != nil {
		return "", err
	}
	switch result = strings.TrimSpace(result); result {
	case "removed", "retained", "restart_required":
		return result, nil
	default:
		return "", fmt.Errorf("invalid Hyper-V removal result")
	}
}
