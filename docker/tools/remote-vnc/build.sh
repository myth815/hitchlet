#!/bin/sh
set -eu

desktop=${1:-basic}
stage=/stage
install -d -m 0755 "$stage/bin" "$stage/lib" "$stage/etc/xdg" \
    "$stage/etc/fonts" "$stage/share/X11" "$stage/share/fonts" /output
install -m 0755 /recipe/desktop-session "$stage/bin/"
cp /recipe/environment "$stage/bin/"
cp "/recipe/profiles/$desktop.sh" "$stage/bin/desktop-profile"
cp /recipe/fonts.conf "$stage/etc/fonts/"
copy_library_deps() {
    ldd "$1" | awk '$2 == "=>" && $3 ~ /^\// { print $3 }' |
    while IFS= read -r library; do
        case "${library##*/}" in
            libc.so.*|libm.so.*|libpthread.so.*|libdl.so.*|librt.so.*)
                continue ;;
        esac
        cp -L "$library" "$stage/lib/${library##*/}"
    done
}
for binary in Xtigervnc tigervncpasswd xkbcomp xdpyinfo xauth openbox xterm pcmanfm tint2 dbus-daemon; do
    cp -L "/usr/bin/$binary" "$stage/bin/$binary"
    copy_library_deps "/usr/bin/$binary"
done
multiarch=$(gcc -print-multiarch)
pixbuf="/usr/lib/$multiarch/gdk-pixbuf-2.0"
install -d "$stage/lib/pixbuf" "$stage/lib/imlib2"
for loader in "$pixbuf"/2.10.0/loaders/*.so; do
    cp -L "$loader" "$stage/lib/pixbuf/"
    copy_library_deps "$loader"
done
"$pixbuf/gdk-pixbuf-query-loaders" "$stage"/lib/pixbuf/*.so |
    sed "s|$stage/|/opt/hitchlet-tools/remote-vnc/|g" > "$stage/lib/pixbuf/loaders.cache"
imlib_png="/usr/lib/$multiarch/imlib2/loaders/png.so"
cp -L "$imlib_png" "$stage/lib/imlib2/"
copy_library_deps "$imlib_png"
nm -D "$stage/bin/Xtigervnc" | awk '$3 == "XkbBinDirectory" { found=1 } END { exit !found }'
gcc -Wall -Wextra -Werror -shared -fPIC /recipe/xkb-path.c -o "$stage/lib/xkb-path.so"
gcc -Wall -Wextra -Werror /recipe/desktop-supervisor.c -o "$stage/bin/desktop-supervisor"
cp -a /etc/xdg/openbox "$stage/etc/xdg/"
sed -i '\|/var/lib/openbox/debian-menu.xml|d' "$stage/etc/xdg/openbox/rc.xml"
cp -a /usr/share/X11/xkb /usr/share/X11/locale "$stage/share/X11/"
if [ -d /etc/X11/app-defaults ]; then
    cp -a /etc/X11/app-defaults "$stage/share/X11/"
fi
cp -a /usr/share/fonts/X11 /usr/share/fonts/truetype "$stage/share/fonts/"
cp -a /usr/share/themes /usr/share/icons "$stage/share/"
install -d "$stage/share/icons/hitchlet"
for icon in system-file-manager utilities-terminal; do
    rsvg-convert -w 32 -h 32 "/usr/share/icons/Humanity/apps/48/$icon.svg" \
        -o "$stage/share/icons/hitchlet/$icon.png"
done
cp -a /usr/share/glib-2.0 "$stage/share/"
cp -a /usr/share/mime "$stage/share/"
cp -a /recipe/desktop/applications /recipe/desktop/pcmanfm "$stage/share/"
cp /recipe/desktop/tint2rc /recipe/desktop/session.conf "$stage/etc/"
cp -a /usr/share/doc "$stage/share/"

if [ "$desktop" != basic ]; then
    python3 /recipe/profiles/copy-files.py "$stage"
    python3 /recipe/profiles/copy-libraries.py "$stage" "$multiarch"
    python3 /recipe/profiles/relocate-resources.py "$stage" "$multiarch" "$desktop"
    if [ "$desktop" = xfce ]; then
        cp /recipe/profiles/xfce-panel.xml "$stage/etc/xdg/xfce4/panel/default.xml"
    fi
    if [ -f "/recipe/profiles/$desktop.gschema.override" ]; then
        cp "/recipe/profiles/$desktop.gschema.override" "$stage/share/glib-2.0/schemas/99-hitchlet.gschema.override"
    fi
    # D-Bus actions run in the isolated desktop session and resolve packaged helpers.
    find "$stage/share/dbus-1/services" -name '*.service' -type f -exec \
      sed -i 's|^Exec=/usr/|Exec=/opt/hitchlet-tools/remote-vnc/|' {} + 2>/dev/null || :
    find "$stage/share/applications" -name '*.desktop' -type f -exec \
      sed -i 's|^\(Exec\|TryExec\)=/usr/|\1=/opt/hitchlet-tools/remote-vnc/|' {} +
    glib-compile-schemas "$stage/share/glib-2.0/schemas"
fi
printf '%s\n' "$multiarch" > "$stage/lib/architecture"
printf '%s\n' "$desktop" > "$stage/desktop"

size=$(du -sk "$stage" | cut -f1)
inodes=$(find "$stage" | wc -l)
truncate -s "$(( (size + size / 8 + 8192) * 1024 ))" /output/disk.ext4
mke2fs -q -F -t ext4 -b 4096 -m 0 -O '^has_journal' -N "$((inodes + 256))" \
    -E root_owner=0:0 -d "$stage" /output/disk.ext4
e2fsck -pf /output/disk.ext4
resize2fs -M /output/disk.ext4
e2fsck -fn /output/disk.ext4
cd /output
sha256sum disk.ext4 > disk.sha256
