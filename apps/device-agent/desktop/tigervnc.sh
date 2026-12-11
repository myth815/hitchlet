set -eu
user=$1
principal=$2
marker=$3
IFS= read -r password
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
command -v apt-get >/dev/null && command -v systemctl >/dev/null && test -d /run/systemd/system || exit 42
# Validate the local account before installing a service for it.
awk -F: -v u="$user" -v p="$principal" -v m="Hitchlet-managed-$marker" '$1==u && $3==p && $5==m {ok=1} END {exit !ok}' /etc/passwd || exit 42
umask 077
root=/var/lib/hitchlet/remote-desktop
dir="$root/$marker"
unit="hitchlet-vnc-$marker"
install -d -m 0700 "$root" "$dir"
exec 9>"$root/setup.lock"
flock 9
if ! systemctl is-active --quiet "$unit" && { test -S /tmp/.X11-unix/X47 || ss -Hlnt 'sport = :5900' | grep -q .; }; then
  exit 43
fi
if ! command -v Xtigervnc >/dev/null || ! command -v openbox-session >/dev/null || ! command -v nc >/dev/null || ! command -v xterm >/dev/null || ! command -v xauth >/dev/null || ! command -v tigervncpasswd >/dev/null; then
  apt-get -o DPkg::Lock::Timeout=30 update -qq >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=30 install -qqy --no-install-recommends tigervnc-standalone-server tigervnc-tools openbox xterm xfonts-base xauth netcat-openbsd >/dev/null
fi
printf '%s\n' "$password" | tigervncpasswd -f >"$dir/passwd.new"
unset password
vnc_listening() {
  ss -Hlnt 'sport = :5900' | awk '$4 == "127.0.0.1:5900" { found=1 } END { exit !found }'
}
if cmp -s "$dir/passwd.new" "$dir/passwd" && systemctl is-active --quiet "$unit" && vnc_listening; then
  rm -f "$dir/passwd.new"
  exit 0
fi
mv -f "$dir/passwd.new" "$dir/passwd"
install -d -m 0755 /usr/local/lib/hitchlet
cat >"/usr/local/lib/hitchlet/$unit" <<'HITCHLET_DESKTOP'
#!/bin/sh
set -eu
export DISPLAY=:47 XAUTHORITY="$RUNTIME_DIRECTORY/Xauthority"
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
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
User=$user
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
  systemctl is-active --quiet "$unit" && vnc_listening && exit 0
  sleep 1
done
exit 44
