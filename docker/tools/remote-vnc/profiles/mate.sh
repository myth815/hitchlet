export XDG_CURRENT_DESKTOP=MATE XDG_SESSION_DESKTOP=mate XDG_MENU_PREFIX=mate-
start_component marco --no-composite
start_component caja --force-desktop --no-default-window
(cd "$pack" && exec "$pack/bin/mate-panel") &
children="$children $!"
