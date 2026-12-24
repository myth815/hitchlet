export XDG_CURRENT_DESKTOP=XFCE XDG_SESSION_DESKTOP=xfce XDG_MENU_PREFIX=xfce-
panel_config="$XDG_CONFIG_HOME/xfce4/xfconf/xfce-perchannel-xml"
mkdir -p "$panel_config"
if [ ! -f "$panel_config/xfce4-panel.xml" ]; then
    cp "$pack/etc/xdg/xfce4/panel/default.xml" "$panel_config/xfce4-panel.xml"
fi
(cd "$pack" && exec "$pack/bin/xfwm4" --compositor=off) &
children="$children $!"
"$pack/bin/xfsettingsd" &
start_component xfdesktop
(cd "$pack" && exec "$pack/bin/xfce4-panel") &
children="$children $!"
