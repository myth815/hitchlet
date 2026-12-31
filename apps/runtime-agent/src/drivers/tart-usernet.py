"""Per-run trusted NAT. Only the two original children own the data path."""
import array
import contextlib
import errno
import http.client
import json
import os
import select
import shutil
import signal
import socket
import subprocess
import sys
import time
import threading

GATEWAY = b"\xc0\xa8\x05\x02"
SUBNET = "192.168.5."


def allow(frame, mac):
    # Lima maps the gateway to the host's loopback. Do not publish local
    # services to the guest. SSH is initiated in the opposite direction.
    if len(frame) < 14 or frame[6:12] != mac:
        return False
    if frame[12:14] == b"\x08\x06":
        return True  # ARP
    if frame[12:14] != b"\x08\x00" or len(frame) < 34 or frame[14] >> 4 != 4:
        return False
    dst = frame[30:34]
    if dst[0] == 127 or dst == bytes(4):
        return False
    if dst != GATEWAY:
        return True
    if frame[14] != 0x45 or frame[20] & 0x3f or frame[21] or len(frame) < 42:
        return False
    port = int.from_bytes(frame[36:38], "big")
    if frame[23] == 17:
        return port == 53 or (port == 67 and frame[34:36] == b"\x00D")
    if frame[23] != 6 or len(frame) < 54:
        return False
    return port == 53 or (frame[34:36] == b"\x00\x16" and bool(frame[47] & 16))


class Control(http.client.HTTPConnection):
    def __init__(self, api):
        super().__init__("localhost")
        self.api = api

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(1)
        self.sock.connect(self.api)


def request(api, path, body=None):
    with contextlib.closing(Control(api)) as client:
        client.request("POST" if body else "GET", "/services/" + path,
                       json.dumps(body) if body else None, {"Content-Type": "application/json"})
        response = client.getresponse()
        if response.status != 200:
            raise OSError("usernet API unavailable")
        raw = response.read(16384)
        return json.loads(raw) if raw else None


def discover(api, mac, allocate):
    leases = request(api, "dhcp/leases")
    ips = [ip for ip, addr in leases.items() if addr.lower() == mac]
    if len(ips) != 1 or not ips[0].startswith(SUBNET):
        return None
    ip = ips[0]
    if ip == socket.inet_ntoa(GATEWAY) or not 1 <= int(ip.split(".")[-1]) <= 254:
        return None
    entries = request(api, "forwarder/all")
    if allocate and not entries:
        # The OS selects a candidate. Only the network process may bind it.
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        request(api, "forwarder/expose", {"local": "127.0.0.1:%d" % port,
                "remote": ip + ":22", "protocol": "tcp"})
        entries = request(api, "forwarder/all")
    if not entries or len(entries) != 1:
        return None
    mapping = entries[0]
    if mapping["protocol"] != "tcp" or mapping["remote"] != ip + ":22":
        return None
    host, port = mapping["local"].rsplit(":", 1)
    if host != "127.0.0.1" or not 1024 <= int(port) <= 65535:
        return None
    return {"ipAddress": ip, "sshLoopbackPort": int(port)}


def pair(stack):
    ends = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
    for s in ends:
        stack.enter_context(s)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 1024 * 1024)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
    return ends


def serve(status, api, owner):
    # A slow management read must not interrupt an active data path.
    endpoint = None
    while True:
        try:
            client, _ = status.accept()
        except OSError:
            return
        with client:
            try:
                client.settimeout(.2)
                current = discover(api, owner["mac"], endpoint is None)
                if current and (not endpoint or current == endpoint):
                    endpoint = current
                    client.sendall(json.dumps({**owner, **endpoint}).encode())
            except (OSError, ValueError, AttributeError, KeyError, TypeError, http.client.HTTPException):
                pass  # Incomplete readback is not an address.


def bridge(vm, net, guest, uplink, mac):
    guest.setblocking(False)
    uplink.setblocking(False)
    while vm.poll() is None:
        if net.poll() is not None:
            return vm.wait()  # never destroy a running VM on network failure
        for sender in select.select([guest, uplink], [], [], .15)[0]:
            try:
                frame = sender.recv(65536)
                if sender is uplink:
                    guest.send(frame)
                elif allow(frame, mac):
                    uplink.send(frame)
            except (BlockingIOError, InterruptedError):
                pass  # Backpressure drops one datagram.
            except OSError as error:
                if error.errno != errno.ENOBUFS:
                    return vm.wait()
    return vm.returncode


def run(session, marker, mac, executable, *arguments):
    owner = {"session": session, "mac": mac.lower(), "vmName": arguments[-1]}
    root = "/tmp/hxnet-" + session
    api = root + "/api"
    fd = root + "/fd"
    os.umask(0o077)
    os.mkdir(root, 0o700)
    net, vm = None, None
    try:
        lima = shutil.which("limactl", path="/opt/homebrew/bin:/usr/local/bin")
        if not lima:
            raise RuntimeError("usernet unavailable")
        net = subprocess.Popen([lima, "usernet", "--endpoint", api, "--listen", fd,
                                "--subnet", SUBNET + "0/24"],
                               cwd=root, env={"HOME": root, "PATH": "/usr/bin:/bin"})
        deadline = time.monotonic() + 8
        while not os.path.exists(fd):
            if net.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("usernet failed to start")
            time.sleep(.025)
        with contextlib.ExitStack() as stack:
            uplink, backend = pair(stack)
            guest, device = pair(stack)
            # Keep both descriptors until teardown. Closing the sender during
            # SCM_RIGHTS transfer intermittently breaks the pair on Darwin.
            channel = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
            channel.connect(fd)
            channel.sendmsg([b"\0"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS,
                                       array.array("i", [backend.fileno()]))])
            status = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
            status.bind(root + "/status")
            status.listen(4)
            vm = subprocess.Popen([executable, "run", "--net-fd=" + str(device.fileno()), *arguments],
                                  pass_fds=(device.fileno(),))
            device.close()
            threading.Thread(target=serve, args=(status, api, owner), daemon=True).start()
            return bridge(vm, net, guest, uplink, bytes.fromhex(mac.replace(":", "")))
    finally:
        # The durable receipt also fences release after a Runtime restart.
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        if vm is not None:
            vm.wait()
        if net is not None:
            net.terminate()
            try:
                net.wait(2)
            except subprocess.TimeoutExpired:
                net.kill()
                net.wait()
        shutil.rmtree(root)
        with open(marker + ".part", "x") as out:
            json.dump(owner, out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(marker + ".part", marker)


if __name__ == "__main__":
    sys.exit(run(*sys.argv[1:]))
