package power

import (
	"context"
	"encoding/json"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const windowsPowerShell = "powershell.exe"

// Providers are optional. Keep the raw ASUS reply separate from named values.
const windowsACQuery = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ProgressPreference='SilentlyContinue'
$ErrorActionPreference='SilentlyContinue'
$asus = Get-CimInstance -Namespace root\wmi -ClassName ASUSManagement | Where-Object Active | Select-Object -First 1
$g3 = $null
if ($asus) {
  $r = Invoke-CimMethod -InputObject $asus -MethodName GetOptionData -Arguments @{OptionName='StateAfterG3'}
  if ($r) { $g3 = [pscustomobject]@{success=$r.ReturnValue;error=$r.ErrorCode;value=$r.Value} }
}
$rows = @(
  Get-CimInstance -Namespace root\wmi -ClassName Lenovo_BiosSetting | ForEach-Object {
    $pair = ($_.CurrentSetting -split ';',2)[0] -split ',',2
    if ($pair.Count -eq 2) { [pscustomobject]@{name=$pair[0];value=$pair[1]} }
  }
  Get-CimInstance -Namespace root\HP\InstrumentedBIOS -ClassName HP_BIOSEnumeration | ForEach-Object {
    [pscustomobject]@{name=$_.Name;value=$_.CurrentValue}
  }
  Get-CimInstance -Namespace root\dcim\sysman\biosattributes -ClassName EnumerationAttribute | ForEach-Object {
    [pscustomobject]@{name=$_.AttributeName;value=$_.CurrentValue}
  }
  Get-CimInstance -Namespace root\dcim\sysman -ClassName DCIM_BIOSEnumeration | ForEach-Object {
    [pscustomobject]@{name=$_.AttributeName;value=$_.CurrentValue}
  }
)
$ac = @($rows | Where-Object { $_.name -match 'power|pwr|AC|G3' -and $_.value -is [string] })
[pscustomobject]@{asus=$g3;rows=$ac} | ConvertTo-Json -Depth 3 -Compress
`

func nativeACRecovery(ctx context.Context) host.ACRecoveryMode {
	data, err := service.CommandOutput(ctx, windowsPowerShell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsACQuery)
	var probe windowsACSettings
	if err != nil || json.Unmarshal([]byte(data), &probe) != nil {
		return host.ACRecoveryUnknown
	}
	return probe.recovery()
}
