export XDG_CURRENT_DESKTOP=X-Cinnamon XDG_SESSION_DESKTOP=cinnamon XDG_MENU_PREFIX=cinnamon-
export CINNAMON_DATADIR="$pack/share/cinnamon" CINNAMON_JS="$pack/share/cinnamon/js"
export GI_TYPELIB_PATH="$pack/lib/$arch/cjs/girepository-1.0:$pack/lib/$arch/cinnamon:$pack/lib/$arch/muffin:$pack/lib/girepository-1.0:$GI_TYPELIB_PATH"
export LIBGL_ALWAYS_SOFTWARE=1
start_component cinnamon --replace
start_component nemo-desktop
