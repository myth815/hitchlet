"""Relocate fixed resource paths for the Ubuntu desktop builds that need it."""

import pathlib
import sys

stage = pathlib.Path(sys.argv[1])
multiarch = sys.argv[2]
desktop = sys.argv[3]
desktop_paths = {
    "xfce": {
        "bin/xfce4-panel": (
            f"/usr/lib/{multiarch}/xfce4/panel/migrate",
            f"/usr/lib/{multiarch}/xfce4/panel/plugins",
            f"/usr/lib/{multiarch}/xfce4/panel/wrapper",
            "/usr/share/xfce4/panel/plugins",
        ),
        "bin/xfwm4": (
            f"/usr/lib/{multiarch}/xfce4/xfwm4/helper-dialog",
            "/usr/share/xfwm4",
            "/usr/share/themes",
        ),
    },
    "mate": {
        "bin/mate-panel": (
            "/usr/share/mate-panel/layouts/%s.layout",
            "/usr/share/mate-panel/applets",
            f"/usr/lib/{multiarch}/mate-panel/modules",
        ),
    },
    "gnome": {
        f"lib/{multiarch}/libmutter-14.so.0": (
            "/usr/libexec/mutter-x11-frames",
        ),
    },
}

for program, paths in desktop_paths.get(desktop, {}).items():
    executable = stage / program
    data = executable.read_bytes()
    for path in paths:
        original = path.encode() + b"\0"
        packaged = (
            pathlib.Path(path).name
            if desktop == "gnome"
            else "." + path.removeprefix("/usr")
        ).encode()
        if data.count(original) != 1:
            raise ValueError(f"{program} resource path changed: {path}")
        # The ELF layout stays fixed. The panel programs use the pack directory.
        data = data.replace(original, packaged.ljust(len(original), b"\0"))
    executable.write_bytes(data)
