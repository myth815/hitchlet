"""Hyper-V Ubuntu project enrollment. The SSH side has no privileged NetBird access."""

import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import socket
import stat
import struct
import subprocess
import sys
import time
from urllib.parse import urlsplit


SOCKET = "/run/hitchlet-project.sock"
STATE = Path("/var/lib/hitchlet-project")
CLIENT = Path("/var/lib/netbird")
CONTROL = Path("/run/netbird.sock")
LEGACY = (Path("/etc/netbird/config.json"), Path("/etc/wiretrustee/config.json"))
LIMIT = 4096


def check(ok):
    if not ok:
        raise ValueError("guest_project_unavailable")


def command(*args, secret=None):
    return subprocess.run(
        args,
        input=secret,
        stdin=subprocess.DEVNULL if secret is None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=True,
        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root", "LANG": "C"},
        timeout=12,
    ).stdout.decode()


def origin(url):
    parsed = urlsplit(url)
    check(
        parsed.scheme in ("https", "http")
        and parsed.hostname
        and not parsed.username
        and not parsed.password
        and parsed.path in ("", "/")
        and not parsed.query
        and not parsed.fragment
    )
    host = parsed.hostname
    if parsed.scheme == "http":
        ipaddress.IPv4Address(host)
    if ":" in host:
        host = "[" + str(ipaddress.IPv6Address(host)) + "]"
    else:
        check(re.fullmatch("[a-z0-9.-]+", host))
    port = parsed.port
    if port is not None and port != (443 if parsed.scheme == "https" else 80):
        host += ":" + str(port)
    return parsed.scheme + "://" + host


def native_json(path):
    info = path.lstat()
    check(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)
    return json.loads(path.read_bytes())


def profile_identity(expected):
    # NetBird 0.86.1 profilemanager regenerates absent identity fields at
    # startup. Check the original profile *before* starting a stopped daemon.
    check(native_json(CLIENT / "active_profile.json")["name"] == "default")
    profile = native_json(CLIENT / "default.json")
    url = profile["ManagementURL"]
    check(
        origin(url["Scheme"] + "://" + url["Host"]) == expected
        and profile["DisableClientRoutes"] is True
        and profile["DisableServerRoutes"] is True
        and profile["WgIface"] == "wt0"
        and not profile["DisableDNS"]
        and not profile["DisableAutoConnect"]
    )
    keys = [profile[k] for k in ("PrivateKey", "AuthKey", "SSHKey")]
    check(all(isinstance(k, str) and k for k in keys))
    return hashlib.sha256(json.dumps(keys).encode()).hexdigest()


def initial_status():
    restricted_control()
    # An unregistered daemon must still be waiting for login. Never pass
    # a setup key to a daemon that has resumed a profile of its own.
    status = json.loads(command("/usr/bin/netbird", "status", "--json"))
    check(status["daemonStatus"] == "NeedsLogin")


def observed(target):
    status = json.loads(command("/usr/bin/netbird", "status", "--json"))
    check(
        status["daemonStatus"] == "Connected"
        and status["management"]["connected"] is True
        and status["signal"]["connected"] is True
        and origin(status["management"]["url"]) == target["origin"]
    )
    address = str(ipaddress.IPv4Interface(status["netbirdIp"]).ip)
    public, fqdn = status["publicKey"], status["fqdn"]
    check(re.fullmatch("[a-zA-Z0-9+/=_-]{8,128}", public) and re.fullmatch("[a-zA-Z0-9.-]{1,255}", fqdn))
    # Ephemeral peer labels can include an address suffix. The Controller
    # checks the full FQDN against the enrolled peer and the original group.
    domain = fqdn.partition(".")[2]
    links = json.loads(command("ip", "-j", "-4", "address", "show", "dev", "wt0"))
    check(
        any(
            link["ifname"] == "wt0" and any(a.get("local") == address for a in link["addr_info"])
            for link in links
        )
    )
    check(
        domain
        and address in command("resolvectl", "dns", "wt0").split()
        and domain in [d.lstrip("~") for d in command("resolvectl", "domain", "wt0").split()]
    )
    return {"address": address, "publicKey": public, "fqdn": fqdn}


def wait_for(read, seconds):
    deadline = time.monotonic() + seconds
    while True:
        try:
            return read()
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.25)


def restricted_control():
    info = CONTROL.lstat()
    check(stat.S_ISSOCK(info.st_mode) and info.st_uid == info.st_gid == 0 and not info.st_mode & 0o007)


def service():
    unit = command(
        "systemctl", "show", "netbird.service", "--property=ActiveState,UnitFileState,Environment,ExecStart"
    )
    # Approved template: service install --allow-group root, default paths.
    check(
        "UnitFileState=disabled" in unit
        and re.search(r"--allow-group[= ](gid:0|root)(?:\s|;|$)", unit)
        and not re.search(
            r"--config\b| -c\b|NB_(STATE_DIR|CONFIG|SETUP_KEY)=|--enable-json-socket|--disable-update-settings",
            unit,
        )
    )
    return next(line.split("=", 1)[1] for line in unit.splitlines() if line.startswith("ActiveState="))


def preflight(owner):
    # The SSH probe runs before obtaining a key. Check again under the
    # registration lock so this read-only probe grants no authority.
    check(all(shutil.which(tool) for tool in ("/usr/bin/netbird", "resolvectl", "ip")))
    command("systemctl", "is-active", "--quiet", "systemd-resolved.service")
    active = service()
    binding = STATE / "binding.json"
    if not binding.exists():
        check(
            active == "inactive"
            and not CONTROL.exists()
            and "wt0" not in dict(socket.if_nameindex()).values()
            and not any(p.exists() for p in LEGACY)
            and not any(CLIENT.glob("*/*.json"))
            and not (CLIENT / "default.json").exists()
            and not (CLIENT / "active_profile.json").exists()
        )
        return None, active
    saved = json.loads(binding.read_bytes())
    check(saved["target"]["owner"] == owner)
    if set(saved) == {"target", "stage"} and saved["stage"] == "registering":
        # The setup key may already be spent. Inspect only this still-live
        # registration; never restart an unpinned profile or issue a new login.
        check(active == "active")
        saved = {"target": saved["target"], "identity": profile_identity(saved["target"]["origin"])}
    else:
        check(saved.get("identity") == profile_identity(saved["target"]["origin"]))
    if active == "active":
        restricted_control()
    else:
        check(active in ("inactive", "failed"))
    return saved, active


def save_binding(binding, value):
    temporary = STATE / "pending.json"
    with temporary.open("w") as file:
        json.dump(value, file)
        file.flush()
        os.fsync(file.fileno())
    temporary.replace(binding)


def project(request, owner):
    target = {k: request[k] for k in ("owner", "origin", "hostname")}
    check(
        owner == target["owner"]
        and re.fullmatch("[0-9a-f]{64}", owner)
        and re.fullmatch("h-[0-9a-f]{32}", target["hostname"])
        and origin(target["origin"]) == target["origin"]
    )
    binding = STATE / "binding.json"
    with (STATE / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        check(("setupKey" in request) != binding.exists())
        saved, active = preflight(owner)
        if "setupKey" in request:
            check(len(request) == 4 and re.fullmatch("[A-Za-z0-9_-]{1,512}", request["setupKey"]))
            # Claim once, even if SSH disconnects or the first reply is lost.
            with binding.open("x") as file:
                json.dump({"target": target}, file)
                file.flush()
                os.fsync(file.fileno())
            command("systemctl", "start", "netbird.service")
            wait_for(initial_status, 4)
            save_binding(binding, {"target": target, "stage": "registering"})
            # NetBird reads the file via os.ReadFile. Pass a private pipe,
            # not a command-line credential or a persistent setup file.
            command(
                "/usr/bin/netbird",
                "up",
                "--management-url",
                target["origin"],
                "--hostname",
                target["hostname"],
                "--disable-client-routes",
                "--disable-server-routes",
                "--setup-key-file",
                "/dev/stdin",
                secret=request["setupKey"].encode(),
            )
            saved = {"target": target, "identity": profile_identity(target["origin"])}
            save_binding(binding, saved)
        else:
            check(request == target == saved["target"])
            if active != "active":
                command("systemctl", "start", "netbird.service")
                wait_for(restricted_control, 4)

        proof = wait_for(lambda: observed(target), 12)
        check(saved["identity"] == profile_identity(target["origin"]))
        if "proof" in saved:
            check(saved["proof"] == proof)
        else:
            save_binding(binding, dict(saved, proof=proof))
        return proof


def peer_uid(channel):
    cred = channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
    return struct.unpack("3i", cred)[1]


def read_line(stream):
    data = stream.read(LIMIT + 1)
    check(0 < len(data) <= LIMIT and b"\n" not in data[:-1])
    return data


def serve(channel, account, owner):
    user = pwd.getpwnam(account)
    check(peer_uid(channel) == user.pw_uid != 0 and 0 not in os.getgrouplist(account, user.pw_gid))
    channel.settimeout(3)
    with channel.makefile("rb") as stream:
        data = read_line(stream)
    if data == b"check\n":
        preflight(owner)
        response = owner
    else:
        response = project(json.loads(data), owner)
    channel.sendall(json.dumps(response).encode() + b"\n")


def exchange(data):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
        channel.settimeout(52)
        channel.connect(SOCKET)
        check(peer_uid(channel) == 0)
        channel.sendall(data)
        channel.shutdown(socket.SHUT_WR)
        with channel.makefile("rb") as stream:
            return json.loads(read_line(stream))


def run(args, stdin):
    if args == ["--check"]:
        owner = exchange(b"check\n")
        check(re.fullmatch("[0-9a-f]{64}", owner))
        print(owner)
    elif not args:
        proof = exchange(read_line(stdin))
        check(set(proof) == {"address", "publicKey", "fqdn"})
        print(json.dumps(proof))
    else:
        check(args[0] == "--serve" and os.getuid() == 0)
        with socket.socket(fileno=0) as connection:
            serve(connection, *args[1:])


if __name__ == "__main__":
    try:
        run(sys.argv[1:], sys.stdin.buffer)
    except Exception:
        sys.stderr.write("guest_project_unavailable\n")
        sys.exit(1)
