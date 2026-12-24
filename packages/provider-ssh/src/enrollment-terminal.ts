import { unixOwnership } from "./enrollment-unix-ownership.js";
import { windowsOwnership } from "./enrollment-windows-ownership.js";
import type { HostManagedAccount } from "@hitchlet/contracts/admin";

/** Enables terminal allocation on the existing managed SSH authorization. */
export function enrollmentTerminalProgram(
  account: HostManagedAccount,
  key: string,
): string {
  const { username, principal, marker, platform } = account;
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/.test(key))
    throw new Error("Invalid managed public key");
  if (platform === "windows") {
    return String.raw`$ErrorActionPreference = 'Stop'
${windowsOwnership}
try {
  $user = Get-Owned '${username}' '${principal}' '${marker}'
  if (!$user -or $user.Description -ne 'Hitchlet:${marker}') { throw 'Managed account changed' }
  $file = Join-Path $sshRoot 'hitchlet-${marker}-authorized_keys'
  $pattern = '^restrict,(?:pty,)?from="[^"]+" ' + [regex]::Escape('${key}') + '(?:\s|$)'
  $lines = @(Get-Content -LiteralPath $file)
  if (!($lines | Where-Object { $_ -match $pattern })) { throw 'Managed key is missing' }
  $updated = @($lines | ForEach-Object {
    if ($_ -match $pattern) { $_ -replace '^restrict,from=', 'restrict,pty,from=' } else { $_ }
  })
  if (($lines -join [Environment]::NewLine) -ne ($updated -join [Environment]::NewLine)) {
    Save-Text $file ($updated -join [Environment]::NewLine)
    & icacls.exe $file /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Unable to preserve SSH key ACL' }
  }
} finally { $lockStream.Dispose() }
`;
  }
  return `set -eu
system=$(uname -s)
case "$system" in Linux) state=/var/lib/hitchlet ;; Darwin) state=/var/db/hitchlet ;; *) exit 2 ;; esac
${unixOwnership}
owned '${username}' '${principal}' '${marker}' || exit 1
marker_matches '${username}' '${marker}'
home=$(account_home '${username}')
authorized="$home/.ssh/authorized_keys"
[ -d "$home" ] && [ ! -L "$home" ] && [ ! -L "$home/.ssh" ] && [ -f "$authorized" ] && [ ! -L "$authorized" ]
temp=$(mktemp "$home/.ssh/.hitchlet-keys.XXXXXXXX")
if ! awk -v pub='${key}' '
  $1 ~ /^restrict,(pty,)?from="[^"]+"$/ && $2 " " $3 == pub {
    found=1; sub(/^restrict,from=/,"restrict,pty,from=")
  }
  { print }
  END { if(!found) exit 1 }
' "$authorized" >"$temp"; then rm -f "$temp"; exit 1; fi
if cmp -s "$authorized" "$temp"; then rm -f "$temp"; exit 0; fi
chmod 600 "$temp"
chown '${username}' "$temp"
mv -f "$temp" "$authorized"
`;
}
