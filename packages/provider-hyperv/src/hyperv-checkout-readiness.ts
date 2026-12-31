import {
  runSshReadinessCommand,
  type SshReadinessInput,
} from "@hitchlet/provider-ssh";

type Workspace = Readonly<{
  slotId: string;
  diskId: string;
  partitionId: string;
}>;
const guid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const linuxProbe = String.raw`
set -eu
cloud-init status --wait >/dev/null
phase=$1; qualification=$2; shift 2
proof() (
  if [ "$phase" != none ]; then
    marker="$1/.hitchlet-qualification-$qualification"
    if [ "$phase" = write ] && [ ! -e "$marker" ]; then
      (umask 077; set -C; printf '%s' "$qualification" > "$marker")
    fi
    test -f "$marker" && test ! -L "$marker"
    test "$(cat -- "$marker")" = "$qualification"
  fi
  token=$(cat /proc/sys/kernel/random/uuid)
  file=$(mktemp "$1/.hitchlet-probe.XXXXXXXX")
  trap 'rm -f -- "$file"' EXIT
  printf '%s' "$token" > "$file"
  test "$(cat -- "$file")" = "$token"
  rm -- "$file"
  test ! -e "$file"
)
root=$(findmnt -nro MAJ:MIN -T /)
test -n "$root" && test "$(findmnt -nro MAJ:MIN -T "$HOME")" = "$root"
proof "$HOME"
seen=" $root "
while [ "$#" -gt 0 ]; do
  slot=$1; disk=$2; part=$3; shift 3
  path="/mnt/hitchlet-workspaces/$slot"
  device=$(findmnt -nr -t ext4 -M "$path" -o MAJ:MIN)
  test -n "$device"
  case "$seen" in *" $device "*) exit 1 ;; esac
  seen="$seen$device "
  volume=$(lsblk -lno MAJ:MIN,PATH | awk -v id="$device" '$1 == id {print $2}')
  test -b "$volume"
  test "$(lsblk -ndo PARTUUID "$volume")" = "$part"
  parent=$(lsblk -ndo PKNAME "$volume")
  test "$(lsblk -ndo PTUUID "/dev/${"$"}{parent##*/}")" = "$disk"
  proof "$path"
  printf '%s\n' "$slot"
done
printf 'system\n'
`;

const windowsProbe = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class HitchletVolumePath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetVolumePathName(string path, StringBuilder volume, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetVolumeNameForVolumeMountPoint(string path, StringBuilder name, int size);
    public static string Read(string path) {
        var root = new StringBuilder(32768);
        var name = new StringBuilder(128);
        if (!GetVolumePathName(path, root, root.Capacity) ||
            !GetVolumeNameForVolumeMountPoint(root.ToString(), name, name.Capacity)) throw new Win32Exception();
        return name.ToString();
    }
}
'@
function Confirm-Write([string]$path) {
  if ($phase -ne 'none') {
    $marker=Join-Path $path ('.hitchlet-qualification-'+$qualification)
    if ($phase -eq 'write' -and !(Test-Path -LiteralPath $marker)) {
      $file=[IO.File]::Open($marker,'CreateNew','Write','None')
      try { $file.Write([Text.Encoding]::UTF8.GetBytes($qualification)); $file.Flush($true) }
      finally { $file.Dispose() }
    }
    $item=Get-Item -LiteralPath $marker -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.File]::ReadAllText($marker) -cne $qualification) { throw 'checkout_qualification_content_missing' }
  }
  $token=[guid]::NewGuid().ToString()
  $file=Join-Path $path ('.hitchlet-probe.'+$token)
  $handle=[IO.File]::Open($file,'CreateNew','Write','None')
  try {
    try { $handle.Write([Text.Encoding]::UTF8.GetBytes($token)); $handle.Flush($true) }
    finally { $handle.Dispose() }
    if ([IO.File]::ReadAllText($file) -cne $token) { throw 'checkout_write_readback_failed' }
  } finally { [IO.File]::Delete($file) }
  if (Test-Path -LiteralPath $file) { throw 'checkout_probe_cleanup_failed' }
}
$system=[HitchletVolumePath]::Read($env:SystemDrive+'\')
if ([HitchletVolumePath]::Read($env:USERPROFILE) -ine $system) { throw 'checkout_home_off_system_disk' }
Confirm-Write $env:USERPROFILE
$seen=@($system)
foreach ($slot in $slots) {
  $path=(Join-Path (Join-Path $env:ProgramData 'Hitchlet\Workspaces') $slot)+'\'
  $volume=[HitchletVolumePath]::Read($path)
  if ($volume -in $seen) { throw 'checkout_workspace_volume_reused' }
  $seen+=$volume
  Confirm-Write $path
  [Console]::WriteLine($slot)
}
[Console]::WriteLine('system')
`;

export async function verifyHyperVCheckoutAccess(
  input: SshReadinessInput,
  guest: "linux" | "windows",
  workspaces: readonly Workspace[],
  run = runSshReadinessCommand,
  persistence?: Readonly<{ phase: "write" | "read"; token: string }>,
) {
  const expected = workspaces.map((slot) => slot.slotId);
  if (
    (persistence && !guid.test(persistence.token)) ||
    new Set(expected).size !== expected.length ||
    workspaces.some(
      ({ slotId, diskId, partitionId }) =>
        ![slotId, diskId, partitionId].every((id) => guid.test(id)),
    )
  )
    throw Error("Hyper-V checkout guest identities are invalid");
  const phase = persistence?.phase ?? "none";
  const token = persistence?.token ?? "none";
  const command =
    guest === "linux"
      ? `sh -s -- ${[phase, token, ...workspaces.flatMap(({ slotId, diskId, partitionId }) => [slotId, diskId, partitionId])].join(" ")} <<'HITCHLET_CHECKOUT'\n${linuxProbe}\nHITCHLET_CHECKOUT`
      : "pwsh.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
        Buffer.from(
          `$phase='${phase}';$qualification='${token}';$slots=@(${expected.map((slot) => `'${slot}'`).join(",")})\n${windowsProbe}`,
          "utf16le",
        ).toString("base64");
  const result = await run(input, command, "Hyper-V");
  const actual = result.stdout.trimEnd().split(/\r?\n/);
  if (
    result.exitCode !== 0 ||
    actual.length !== expected.length + 1 ||
    actual.at(-1) !== "system" ||
    expected.some((slot, index) => actual[index] !== slot)
  )
    throw Error("Hyper-V checkout guest read/write evidence is incomplete");
  return actual;
}
