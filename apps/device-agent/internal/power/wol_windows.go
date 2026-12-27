package power

import (
	"context"
	"encoding/json"
	"net"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

// Use the physical adapter's MAC to associate the IP on a Hyper-V external
// switch with its underlying NIC. Optional driver properties are not universal.
const windowsWolQuery = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ProgressPreference='SilentlyContinue'
$ErrorActionPreference='SilentlyContinue'
$rows = @(Get-NetAdapter -Physical | Where-Object Status -eq 'Up' | ForEach-Object {
  $a=$_
  $pm=$a | Get-NetAdapterPowerManagement
  $s5=Get-NetAdapterAdvancedProperty -Name $a.Name -RegistryKeyword S5WakeOnLan -AllProperties | Select-Object -First 1
  $magic=$null
  if ([string]$pm.WakeOnMagicPacket -in 'Enabled','Disabled') { $magic=([string]$pm.WakeOnMagicPacket -eq 'Enabled') }
  $shutdown=$null
  if ($s5 -and $s5.RegistryValue[0] -in '0','1') { $shutdown=($s5.RegistryValue[0] -eq '1') }
  [pscustomobject]@{name=$a.InterfaceDescription;macAddress=$a.MacAddress.Replace('-',':');wireless=($a.ifType -eq 71);magic=$magic;shutdown=$shutdown}
})
ConvertTo-Json -InputObject $rows -Compress
`

func nativeWol(ctx context.Context, cards []net.Interface) map[int]host.WolInterface {
	out := map[int]host.WolInterface{}
	data, err := service.CommandOutput(ctx, service.WindowsPowerShell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsWolQuery)
	var rows []host.WolInterface
	if err != nil || json.Unmarshal([]byte(data), &rows) != nil {
		return out
	}
	for _, card := range cards {
		for _, row := range rows {
			if strings.EqualFold(row.MAC, card.HardwareAddr.String()) {
				out[card.Index] = row
				break
			}
		}
	}
	return out
}
