#!/usr/bin/python3 -IB
"""Tart CLI double. Only the inherited UNIX datagram socket speaks to real Lima."""
import os
from pathlib import Path
import socket
import struct
import sys
import time

root = Path(__file__).parent
if sys.argv[1] != "run":
    os.execv(str(root / "fake-tart"), sys.argv)
assert sys.argv[2].startswith("--net-fd=") and sys.argv[3] == "--no-graphics"
nic = socket.socket(fileno=int(sys.argv[2].split("=")[1]))
assert nic.family == socket.AF_UNIX and nic.type == socket.SOCK_DGRAM
nic.settimeout(2)
mac = bytes.fromhex("020000000022")
broadcast = b"\xff" * 4


def exchange(kind, options=b""):
    # Minimal BOOTP request with DHCP message type and Ethernet client id.
    bootp = struct.pack("!BBBBIHH16s16s64s128s", 1, 1, 6, 0, 123, 0,
                        0x8000, b"", mac, b"", b"")
    body = bootp + bytes.fromhex("63825363") + bytes([53, 1, kind])
    body += options + bytes([61, 7, 1]) + mac + bytes([255])
    udp = struct.pack("!4H", 68, 67, 308, 0) + body.ljust(300, b"\0")
    header = struct.pack("!BBHHHBBH4s4s", 69, 0, 328, 17, 0, 64, 17, 0, bytes(4), broadcast)
    total = sum(struct.unpack("!10H", header))
    while total > 65535:
        total = (total >> 16) + (total & 65535)
    ip = header[:10] + struct.pack("!H", 65535 - total) + header[12:]
    nic.send(b"\xff" * 6 + mac + b"\x08\x00" + ip + udp)
    packet = nic.recv(2048)
    assert packet[34:38] == bytes([0, 67, 0, 68])
    assert bytes([53, 1, {1: 2, 3: 5}[kind]]) in packet[282:]
    return packet[58:62], packet[26:30]


pid = Path(os.environ["TART_HOME"]) / "vms" / sys.argv[-1] / "run.pid"
try:
    ip, server = exchange(1)
    assert exchange(3, bytes([50, 4]) + ip + bytes([54, 4]) + server) == (ip, server)
    pid.write_text(str(os.getpid()))
    time.sleep(25)
except KeyboardInterrupt:
    pass
finally:
    pid.unlink(missing_ok=True)
