export XDG_CURRENT_DESKTOP=LXQt XDG_SESSION_DESKTOP=LXQt XDG_MENU_PREFIX=lxqt-
export LXQT_PANEL_PLUGINS_DIR="$pack/share/lxqt/lxqt-panel"
mkdir -p "$XDG_CONFIG_HOME/lxqt" "$XDG_CONFIG_HOME/pcmanfm-qt/lxqt"
if [ ! -f "$XDG_CONFIG_HOME/lxqt/lxqt.conf" ]; then
    printf '[General]\ntheme=light\nicon_theme=Adwaita\n' > "$XDG_CONFIG_HOME/lxqt/lxqt.conf"
fi
if [ ! -f "$XDG_CONFIG_HOME/lxqt/panel.conf" ]; then
    sed 's/^plugins=.*/plugins=mainmenu,taskbar,worldclock,showdesktop/' \
        "$pack/share/lxqt/panel.conf" > "$XDG_CONFIG_HOME/lxqt/panel.conf"
fi
file_manager="$XDG_CONFIG_HOME/pcmanfm-qt/lxqt/settings.conf"
if [ ! -f "$file_manager" ]; then
    sed -e 's/^IconThemeName=.*/IconThemeName=Adwaita/' \
        -e "s|^Wallpaper=/usr/share/|Wallpaper=$pack/share/|" \
        "$pack/share/pcmanfm-qt/lxqt/settings.conf" > "$file_manager"
fi
start_component openbox --config-file "$pack/etc/xdg/openbox/rc.xml"
start_component pcmanfm-qt --desktop --profile lxqt
start_component lxqt-panel --config "$XDG_CONFIG_HOME/lxqt/panel.conf"
