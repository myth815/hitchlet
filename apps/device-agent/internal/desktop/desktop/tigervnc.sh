set -eu
user=$1
principal=$2
marker=$3
disk=$4
root=$5
unit=$6
test -n "$root" && test "${root#/}" != "$root" || exit 42
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
command -v systemctl >/dev/null && test -d /run/systemd/system || exit 42
# Use the enrolled local account for the desktop service.
awk -F: -v u="$user" -v p="$principal" -v m="Hitchlet-managed-$marker" '$1==u && $3==p && $5==m {ok=1} END {exit !ok}' /etc/passwd || exit 42
umask 077
dir="$root/$marker"
install -d -m 0700 "$root" "$dir"
exec 9>"$root/setup.lock"
flock 9
if ! systemctl is-active --quiet "$unit" && { test -S /tmp/.X11-unix/X47 || ss -Hlnt 'sport = :5900' | grep -q .; }; then
  exit 43
fi
(
  cd "${disk%/*}"
  sha256sum --check --status disk.sha256
) || exit 45
cat >"$dir/passwd.new"
vnc_listening() {
  ss -Hlnt 'sport = :5900' | awk '$4 == "127.0.0.1:5900" { found=1 } END { exit !found }'
}
pack=/opt/hitchlet-tools/remote-vnc
mount="MountImages=$disk:$pack:ro,noload,nosuid,nodev"
desktop="ExecStart=$pack/bin/desktop-supervisor $pack/bin/desktop-session :47 5900 yes %d/passwd /run/$unit 1440x900"
if grep -Fqx "$desktop" "/etc/systemd/system/$unit.service" && grep -Fqx "$mount" "/etc/systemd/system/$unit.service" && cmp -s "$dir/passwd.new" "$dir/passwd" && systemctl is-active --quiet "$unit" && test -f "/run/$unit/ready" && vnc_listening; then
  rm -f "$dir/passwd.new"
  exit 0
fi
cleanup() {
  rm -f "$dir/passwd" "$dir/passwd.new"
  if systemctl disable --now "$unit"; then
    rm -f "/etc/systemd/system/$unit.service"
    systemctl daemon-reload
  fi
  rmdir "$dir" 2>/dev/null || true
}
trap cleanup EXIT
mv -f "$dir/passwd.new" "$dir/passwd"
install -d -m 0755 /usr/local/lib/hitchlet
cat >"/etc/systemd/system/$unit.service" <<HITCHLET_SERVICE
[Unit]
Description=Hitchlet VNC desktop
After=network.target
[Service]
User=$user
WorkingDirectory=~
RuntimeDirectory=$unit
RuntimeDirectoryMode=0700
$mount
LoadCredential=passwd:$dir/passwd
$desktop
KillMode=mixed
TimeoutStopSec=10s
Restart=on-failure
[Install]
WantedBy=multi-user.target
HITCHLET_SERVICE
chmod 0644 "/etc/systemd/system/$unit.service"
systemctl daemon-reload
if systemctl restart "$unit"; then
  for delay in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if systemctl is-active --quiet "$unit" && test -f "/run/$unit/ready" && vnc_listening; then
      systemctl enable "$unit"
      rm -f "/usr/local/lib/hitchlet/$unit"
      trap - EXIT
      exit 0
    fi
    sleep 1
  done
fi
exit 44
