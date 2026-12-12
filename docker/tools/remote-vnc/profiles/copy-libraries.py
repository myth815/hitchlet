"""Collect ELF dependencies, including libraries present in the build base."""

from concurrent.futures import ThreadPoolExecutor
import os
import pathlib
import shutil
import subprocess
import sys

stage = pathlib.Path(sys.argv[1])
multiarch = sys.argv[2]
loader = {**os.environ, "LD_LIBRARY_PATH": f"{stage / 'lib'}:{stage / 'lib' / multiarch}"}
# The guest's dynamic loader supplies these glibc libraries.
system_libraries = ("libc.so.", "libm.so.", "libpthread.so.", "libdl.so.", "librt.so.")


def elf_dependencies(binary):
    result = subprocess.run(
        ["ldd", str(binary)], env=loader, capture_output=True, text=True, check=False
    )
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[1] == "=>" and parts[2].startswith("/"):
            path = pathlib.Path(parts[2])
            if not parts[0].startswith(system_libraries) and not path.is_relative_to(stage):
                yield parts[0], path


def packaged_binaries():
    for directory in ("bin", "libexec", "lib"):
        for path in (stage / directory).rglob("*"):
            if path.is_symlink() or not path.is_file():
                continue
            with path.open("rb") as candidate:
                if candidate.read(4) == b"\x7fELF":
                    yield path


def dependencies(binary):
    return list(elf_dependencies(binary))


binaries = list(packaged_binaries())
with ThreadPoolExecutor(max_workers=6) as processes:
    for libraries in processes.map(dependencies, binaries):
        for name, source in libraries:
            target = stage / "lib" / name
            if not target.exists():
                shutil.copy2(source, target)
