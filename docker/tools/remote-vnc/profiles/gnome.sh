export XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_DESKTOP=gnome GNOME_SHELL_SESSION_MODE=user
export GNOME_SHELL_DATADIR="$pack/share/gnome-shell" GNOME_SHELL_BUILDDIR="$pack/libexec"
export LIBGWEATHER_LOCATIONS_PATH="$pack/lib/$arch/libgweather-4/Locations.bin"
export GI_TYPELIB_PATH="$pack/lib/gnome-shell:$pack/lib/gnome-shell/girepository-1.0:$pack/lib/$arch/mutter-14:$pack/lib/$arch/gjs/girepository-1.0:$GI_TYPELIB_PATH"
export LD_LIBRARY_PATH="$pack/lib/gnome-shell:$pack/lib/$arch/mutter-14:$LD_LIBRARY_PATH"
export LIBGL_ALWAYS_SOFTWARE=1
mkdir -p "$XDG_DATA_HOME/gnome-shell"
# The VNC session has no desktop login manager.
touch "$XDG_DATA_HOME/gnome-shell/lock-warning-shown"
if [ ! -S /run/dbus/system_bus_socket ]; then
    export DBUS_SYSTEM_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/system-bus"
    start_component dbus-daemon --nofork --config-file="$pack/etc/session.conf" --address="$DBUS_SYSTEM_BUS_ADDRESS"
    for attempt in 1 2 3 4 5; do
        test -S "$XDG_RUNTIME_DIR/system-bus" && break
        sleep 0.2
    done
fi
start_component gnome-shell --x11 --replace
