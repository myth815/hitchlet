#!/bin/sh
set -eu
umask 077
state=/run/hitchlet
auth="$state/vnc.auth"
chown root:workspace "$state"
chmod 0750 "$state"
if test -s "$state/vnc-password"; then
  tigervncpasswd -f < "$state/vnc-password" > "$auth.new"
  chown root:workspace "$auth.new"
  chmod 0640 "$auth.new"
  mv -f "$auth.new" "$auth"
  rm -f "$state/vnc-password"
fi
test -s "$auth"
export HOME=/workspace DISPLAY=:1
runuser -u workspace -- /bin/sh -c 'sleep 1; exec xterm' &
exec runuser -u workspace -- Xtigervnc :1 -geometry 1280x800 -depth 24 \
  -rfbport 5900 -localhost no -SecurityTypes VncAuth -PasswordFile "$auth"
