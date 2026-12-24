package devicetools

import (
	"context"
	"fmt"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const windowsPowerShell = "powershell.exe"

const deviceToolImageSuffix = ".vhdx"

func mountDeviceTool(ctx context.Context, image, _ string) (string, func(context.Context) error, error) {
	path := "'" + strings.ReplaceAll(image, "'", "''") + "'"
	unmount := func(ctx context.Context) error {
		return service.RunCommand(ctx, windowsPowerShell, "-NoProfile", "-NonInteractive", "-Command",
			"$ErrorActionPreference='Stop'; $image=Get-DiskImage -ImagePath "+path+"; if ($image.Attached) { $image | Dismount-DiskImage }")
	}
	program := `
$ErrorActionPreference = 'Stop'
$image = Mount-DiskImage -ImagePath ` + path + ` -StorageType VHDX -Access ReadOnly -NoDriveLetter -PassThru
$volumes = @($image | Get-Disk | Get-Partition | Get-Volume | Where-Object FileSystem -eq NTFS)
if ($volumes.Count -ne 1) { throw 'Expected one NTFS tool-pack volume' }
$volumes[0].Path
`
	volume, err := service.CommandOutput(ctx, windowsPowerShell, "-NoProfile", "-NonInteractive", "-Command", program)
	if err != nil || !strings.HasPrefix(volume, `\\?\Volume{`) {
		return "", unmount, fmt.Errorf("mount NTFS tool image: %s: %v", volume, err)
	}
	return volume, unmount, nil
}
