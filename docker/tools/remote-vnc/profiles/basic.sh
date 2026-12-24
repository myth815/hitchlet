mkdir -p "$XDG_CONFIG_HOME/pcmanfm"
cp -r "$pack/share/pcmanfm/hitchlet" "$XDG_CONFIG_HOME/pcmanfm/"
start_component openbox --config-file "$pack/etc/xdg/openbox/rc.xml"
start_component pcmanfm --desktop --profile hitchlet
start_component tint2 -c "$pack/etc/tint2rc"
