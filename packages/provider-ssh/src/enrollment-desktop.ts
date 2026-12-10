import type { HostManagedAccount } from "@hitchlet/contracts/admin";

const vncRoot = "/var/lib/hitchlet/remote-desktop";
export const managedVncUnit = (marker: string) => "hitchlet-vnc-" + marker;
const stateDirectory = (marker: string) => vncRoot + "/" + marker;

function linuxSetup(
  user: string,
  principal: string,
  marker: string,
  password: string,
) {
  const unit = managedVncUnit(marker);
  return `set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
command -v apt-get >/dev/null && command -v systemctl >/dev/null && test -d /run/systemd/system || exit 42
# The account must still be the same locally marked account.
awk -F: -v u='${user}' -v p='${principal}' -v m='Hitchlet-managed-${marker}' '$1==u && $3==p && $5==m {ok=1} END {exit !ok}' /etc/passwd || exit 42
umask 077
root='${vncRoot}'
dir='${stateDirectory(marker)}'
unit='${unit}'
install -d -m 0700 "$root" "$dir"
exec 9>"$root/setup.lock"
flock 9
if ! systemctl is-active --quiet "$unit" && { test -S /tmp/.X11-unix/X47 || ss -Hlnt 'sport = :5900' | grep -q .; }; then
  exit 43
fi
if ! command -v Xtigervnc >/dev/null || ! command -v openbox-session >/dev/null || ! command -v nc >/dev/null || ! command -v xterm >/dev/null || ! command -v xauth >/dev/null; then
  apt-get update -qq >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -qqy --no-install-recommends tigervnc-standalone-server tigervnc-tools openbox xterm xfonts-base xauth netcat-openbsd >/dev/null
fi
printf '%s\\n' '${password.replaceAll("'", "'\"'\"'")}' | tigervncpasswd -f >"$dir/passwd.new"
if cmp -s "$dir/passwd.new" "$dir/passwd" && systemctl is-active --quiet "$unit" && nc -z -w1 127.0.0.1 5900; then
  rm -f "$dir/passwd.new"
  exit 0
fi
mv -f "$dir/passwd.new" "$dir/passwd"
install -d -m 0755 /usr/local/lib/hitchlet
cat >"/usr/local/lib/hitchlet/$unit" <<'HITCHLET_DESKTOP'
#!/bin/sh
set -eu
export DISPLAY=:47 XAUTHORITY="$RUNTIME_DIRECTORY/Xauthority"
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')
touch "$XAUTHORITY"
chmod 600 "$XAUTHORITY"
xauth add "$DISPLAY" MIT-MAGIC-COOKIE-1 "$cookie"
Xtigervnc "$DISPLAY" -rfbport 5900 -localhost yes -SecurityTypes VncAuth -PasswordFile "$CREDENTIALS_DIRECTORY/passwd" -auth "$XAUTHORITY" -geometry 1440x900 -depth 24 -nolisten tcp &
desktop=$!
trap 'kill "$desktop" 2>/dev/null || :' EXIT
for delay in 1 2 3 4 5; do
  test -S /tmp/.X11-unix/X47 && break
  sleep 1
done
openbox-session &
xterm &
wait "$desktop"
HITCHLET_DESKTOP
chmod 0755 "/usr/local/lib/hitchlet/$unit"
cat >"/etc/systemd/system/$unit.service" <<HITCHLET_SERVICE
[Unit]
Description=Hitchlet VNC desktop
After=network.target
[Service]
User=${user}
RuntimeDirectory=$unit
RuntimeDirectoryMode=0700
LoadCredential=passwd:$dir/passwd
ExecStart=/usr/local/lib/hitchlet/$unit
Restart=on-failure
[Install]
WantedBy=multi-user.target
HITCHLET_SERVICE
chmod 0644 "/etc/systemd/system/$unit.service"
systemctl daemon-reload
systemctl enable "$unit"
systemctl restart "$unit"
for delay in 1 2 3 4 5 6 7 8; do
  systemctl is-active --quiet "$unit" && nc -z -w1 127.0.0.1 5900 && exit 0
  sleep 1
done
exit 44
`;
}

function windowsSetup(
  marker: string,
  username: string,
  sid: string,
  password: string,
) {
  return String.raw`$ErrorActionPreference = 'Stop'
try {
  $edition = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').EditionID
  if ($edition -like 'Core*' -or -not (Get-Service TermService -ErrorAction SilentlyContinue)) { exit 42 }
  $base = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
  if ((Get-ItemProperty "$base\WinStations\RDP-Tcp").PortNumber -ne 3389) { exit 42 }
  $account = Get-LocalUser -Name '${username}'
  if ($account.SID.Value -ne '${sid}' -or $account.Description -ne 'Hitchlet:${marker}') { exit 42 }
  $source = ($env:SSH_CONNECTION -split ' ')[0]
  $ip = $null
  if (!$source -or ![System.Net.IPAddress]::TryParse($source, [ref]$ip)) { exit 44 }
  $rule = 'Hitchlet-RemoteDesktop-${marker}'
  if (!(Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name $rule -DisplayName 'Hitchlet RDP from Controller' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3389 -RemoteAddress $source | Out-Null
  } else {
    Set-NetFirewallRule -Name $rule -Enabled True -RemoteAddress $source | Out-Null
  }
  Set-ItemProperty $base fDenyTSConnections 0
  Start-Service TermService
  Set-LocalUser -SID $account.SID -Password (ConvertTo-SecureString '${password.replaceAll("'", "''")}' -AsPlainText -Force)
  exit 0
} catch { exit 44 }
`;
}

/** Produces the native configuration for the enrolled account and its generated password. */
export function renderManagedDesktopSetup(
  account: HostManagedAccount,
  password: string,
): string {
  const { platform, marker, principal, username } = account;
  if (platform === "windows")
    return windowsSetup(marker, username, principal, password);
  if (platform === "linux")
    return linuxSetup(username, principal, marker, password);
  return `set -eu
account='/Users/${username}'
dscl . -read "$account" GeneratedUID | grep -Fx 'GeneratedUID: ${principal}'
dscl . -read "$account" RealName | grep -F 'Hitchlet-managed-${marker}'
dscl . -passwd "$account" '${password.replaceAll("'", "'\"'\"'")}'
`;
}
