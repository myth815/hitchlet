"""Collect the selected desktop's package files under the mounted tool prefix."""

import pathlib
import shutil
import subprocess
import sys

stage = pathlib.Path(sys.argv[1])
mount = pathlib.Path("/opt/hitchlet-tools/remote-vnc")
prefixes = ("/usr/bin/", "/usr/lib/", "/usr/libexec/", "/usr/share/", "/etc/xdg/")

def portable_path(path):
    return path.removeprefix("/usr/") if path.startswith("/usr/") else path.lstrip("/")

packages = pathlib.Path("/tmp/desktop-packages").read_text().splitlines()
files = subprocess.check_output(["dpkg-query", "-L", *packages], text=True).splitlines()
for filename in sorted(set(files)):
    if not filename.startswith(prefixes):
        continue
    source = pathlib.Path(filename)
    if source.is_dir() or not (source.is_file() or source.is_symlink()):
        continue
    relative = portable_path(filename)
    target = stage / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists() or target.is_symlink():
        continue
    if source.is_symlink():
        destination = source.readlink()
        if destination.is_absolute() and str(destination).startswith(prefixes):
            destination = mount / portable_path(str(destination))
        target.symlink_to(destination)
    else:
        shutil.copy2(source, target)
