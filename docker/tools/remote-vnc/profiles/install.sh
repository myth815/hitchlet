#!/bin/sh
set -eu
mesa_packages='libgl1-mesa-dri libglx-mesa0 libegl-mesa0 mesa-libgallium'
case "$1" in
    basic) exit 0 ;;
    lxqt) packages='lxqt-core openbox qterminal' ;;
    xfce) packages='xfce4 thunar xfce4-terminal' ;;
    mate) packages='mate-desktop-environment-core mate-terminal' ;;
    cinnamon) packages="cinnamon cinnamon-session nemo gnome-terminal $mesa_packages" ;;
    plasma) packages="plasma-desktop plasma-workspace kde-config-gtk-style kwin-x11 dolphin konsole $mesa_packages" ;;
    gnome) packages="gnome-shell gnome-session nautilus gnome-terminal $mesa_packages" ;;
    *) exit 2 ;;
esac
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libglib2.0-bin
dpkg-query -W -f '${binary:Package}\n' | LC_ALL=C sort > /tmp/desktop-base-packages
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3-minimal $packages
dpkg-query -W -f '${binary:Package}\n' | LC_ALL=C sort > /tmp/desktop-installed-packages
comm -13 /tmp/desktop-base-packages /tmp/desktop-installed-packages > /tmp/desktop-packages
case "$1" in
    cinnamon|plasma|gnome)
        dpkg-query -W -f '${binary:Package}\n' $mesa_packages >> /tmp/desktop-packages
        ;;
esac
