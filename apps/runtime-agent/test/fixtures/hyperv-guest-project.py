"""Unprivileged tests of the shipped guest code, with a local Unix socket and fake native commands."""

from contextlib import redirect_stdout
import fcntl
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import struct
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


asset = Path(__file__).resolve().parents[2] / "src/drivers/hyperv-guest-project.py"
spec = importlib.util.spec_from_file_location("guest", asset)
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)
native_command = guest.command
target = {"owner": "a" * 64, "hostname": "h-" + "b" * 32, "origin": "https://project.invalid"}
first = dict(target, setupKey="fixture-use-only")
proof = {
    "publicKey": "fixture-public",
    "address": "100.99.0.28",
    "fqdn": target["hostname"] + "-0-28.netbird.selfhosted",
}


class Guest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory(prefix="guest-")
        self.addCleanup(root.cleanup)
        self.base = Path(root.name)
        self.native = self.base / "netbird"
        self.native.mkdir()
        self.state = self.base / "state"
        self.state.mkdir()
        self.profile = self.native / "default.json"
        self.active = self.native / "active_profile.json"
        self.service = "inactive"
        self.unit = "--allow-group gid:0"
        self.initial = "NeedsLogin"
        self.calls = []
        self.enrollments = 0
        self.status = dict(
            proof,
            daemonStatus="Connected",
            netbirdIp=proof["address"] + "/16",
            management={"connected": True, "url": target["origin"] + ":443"},
            signal={"connected": True},
        )
        self.dns = proof["address"]
        self.domain = "~netbird.selfhosted"
        self.wt = proof["address"]
        # Fixture directories contain synthetic client configuration. Never
        # invoke a native adapter or read a real daemon installation.
        native = patch.multiple(
            guest,
            CLIENT=self.native,
            STATE=self.state,
            SOCKET=str(self.base / "ssh"),
            CONTROL=self.base / "control",
            LEGACY=[self.base / "old.json"],
            command=self.execute,
            native_json=lambda path: json.loads(path.read_bytes()),
            restricted_control=lambda: None,
            wait_for=lambda read, _: read(),
        )
        native.start()
        self.addCleanup(native.stop)
        for adapter in (
            patch.object(guest.shutil, "which", side_effect=lambda path: path),
            patch.object(guest.socket, "if_nameindex", return_value=[]),
        ):
            adapter.start()
            self.addCleanup(adapter.stop)

    def execute(self, *args, secret=None):
        self.calls.append(args)
        prefix = args[:2]
        if prefix == ("systemctl", "show"):
            return f"ActiveState={self.service}\nUnitFileState=disabled\nExecStart={{ argv[]=service run {self.unit} ; }}"
        if prefix == ("systemctl", "is-active"):
            self.assertEqual(args[3], "systemd-resolved.service")
            return ""
        if prefix == ("systemctl", "start"):
            self.service = "active"
            return ""
        if prefix == ("/usr/bin/netbird", "up"):
            self.enrollments += 1
            self.assertEqual(secret, first["setupKey"].encode())
            self.assertEqual(
                args[2:],
                (
                    "--management-url",
                    target["origin"],
                    "--hostname",
                    target["hostname"],
                    "--disable-client-routes",
                    "--disable-server-routes",
                    "--setup-key-file",
                    "/dev/stdin",
                ),
            )
            self.profile.write_text(
                json.dumps(
                    {
                        "PrivateKey": "synthetic-private",
                        "AuthKey": "synthetic-auth",
                        "SSHKey": "synthetic-ssh",
                        "ManagementURL": {"Scheme": "https", "Host": "project.invalid:443"},
                        "DisableClientRoutes": True,
                        "DisableServerRoutes": True,
                        "WgIface": "wt0",
                        "DisableDNS": False,
                        "DisableAutoConnect": False,
                    }
                )
            )
            self.active.write_text('{"name":"default"}')
            return ""
        if prefix == ("/usr/bin/netbird", "status"):
            if self.enrollments == 0:
                return json.dumps({"daemonStatus": self.initial})
            return json.dumps(self.status)
        if prefix == ("ip", "-j"):
            return json.dumps([{"ifname": "wt0", "addr_info": [{"local": self.wt}]}])
        if prefix == ("resolvectl", "dns"):
            return "Link 3 (wt0): " + self.dns
        if prefix == ("resolvectl", "domain"):
            return "Link 3 (wt0): " + self.domain
        raise AssertionError("unknown command")

    def run_guest(self, data=target):
        return guest.project(data, target["owner"])

    def test_enroll_retry_and_original_identity_recovery(self):
        self.assertEqual(self.run_guest(first), proof)
        self.assertEqual(self.run_guest(), proof)
        self.service = "inactive"
        self.assertEqual(self.run_guest(), proof)
        self.assertEqual(self.service, "active")
        for request in (
            first,
            dict(target, owner="0" * 64),
            dict(target, hostname="h-" + "c" * 32),
            dict(target, origin="https://other.invalid"),
            dict(target, extra="bad"),
        ):
            with self.assertRaises(ValueError):
                self.run_guest(request)
        self.assertEqual(self.enrollments, 1)
        trace = str(self.calls) + str(proof) + "".join(p.read_text() for p in self.state.iterdir())
        for private in (first["setupKey"], "synthetic-private", "synthetic-auth", "synthetic-ssh"):
            self.assertNotIn(private, trace)

    def test_interrupted_success_uses_only_the_live_original_registration(self):
        # Simulate losing the helper after NetBird registered but before
        # the final profile receipt reached the disk.
        persist = guest.save_binding

        def crash_after_login(binding, state):
            if "identity" in state:
                raise InterruptedError()
            persist(binding, state)

        with patch.object(guest, "save_binding", crash_after_login), self.assertRaises(InterruptedError):
            self.run_guest(first)
        self.assertEqual(self.enrollments, 1)
        self.calls.clear()
        with self.assertRaises(ValueError):
            self.run_guest(first)
        with self.assertRaises(ValueError):
            self.run_guest(dict(target, hostname="h-" + "c" * 32))
        with patch.object(self, "service", "inactive"), self.assertRaises(ValueError):
            self.run_guest()
        with patch.dict(self.status, {"signal": {"connected": False}}), self.assertRaises(ValueError):
            self.run_guest()
        self.assertNotIn("identity", json.loads((self.state / "binding.json").read_text()))
        self.assertEqual(self.run_guest(), proof)
        self.assertIn("identity", json.loads((self.state / "binding.json").read_text()))
        self.assertNotIn(("systemctl", "start", "netbird.service"), self.calls)
        self.assertEqual(self.enrollments, 1)

    def test_clean_template_required(self):
        self.assertEqual(guest.preflight(target["owner"]), (None, "inactive"))
        self.assertEqual(list(self.state.iterdir()), [])
        with patch.object(guest.socket, "if_nameindex", return_value=[(7, "wt0")]):
            with self.assertRaises(ValueError):
                guest.preflight(target["owner"])
        (self.native / "profiles.v1").mkdir()
        for path in (
            self.profile,
            self.active,
            guest.CONTROL,
            guest.LEGACY[0],
            self.native / "profiles.v1/other.json",
        ):
            path.touch()
            with self.assertRaises(ValueError):
                self.run_guest(first)
            path.unlink()
        for invalid in ("", "--allow-group gid:0 --config /other", "--allow-group gid:0 NB_STATE_DIR=/other"):
            self.unit = invalid
            with self.assertRaises(ValueError):
                self.run_guest(first)
        self.assertEqual(self.service, "inactive")
        self.assertEqual(self.enrollments, 0)

    def test_foreign_daemon_receives_no_credential(self):
        self.initial = "Connected"
        with self.assertRaises(ValueError):
            self.run_guest(first)
        self.assertEqual(self.enrollments, 0)
        with self.assertRaises(ValueError):
            self.run_guest(first)

    def test_restart_refuses_a_missing_or_different_profile(self):
        self.run_guest(first)
        self.service = "inactive"
        self.calls.clear()
        profile = json.loads(self.profile.read_text())
        for change in (
            {"PrivateKey": "foreign"},
            {"AuthKey": ""},
            {"SSHKey": "foreign"},
            {"DisableClientRoutes": False},
            {"DisableServerRoutes": False},
            {"ManagementURL": {"Scheme": "https", "Host": "other.invalid"}},
        ):
            self.profile.write_text(json.dumps({**profile, **change}))
            with self.assertRaises(ValueError):
                self.run_guest()
        self.profile.write_text(json.dumps(profile))
        self.active.write_text('{"name":"another"}')
        with self.assertRaises(ValueError):
            self.run_guest()
        self.active.write_text('{"name":"default"}')
        self.profile.unlink()
        with self.assertRaises(FileNotFoundError):
            self.run_guest()
        self.assertNotIn(("systemctl", "start", "netbird.service"), self.calls)
        self.assertEqual(self.enrollments, 1)

    def test_pending_delivery_and_status_are_checked_again_without_reenrolling(self):
        self.dns = "100.99.0.3"
        with self.assertRaises(ValueError):
            self.run_guest(first)
        with self.assertRaises(ValueError):
            self.run_guest(first)
        self.dns = proof["address"]
        self.assertEqual(self.run_guest(), proof)
        for change in (
            {"daemonStatus": "Connecting"},
            {"signal": {"connected": False}},
            {"management": {"connected": False}},
            {"management": {"connected": True, "url": "https://foreign.invalid"}},
            {"publicKey": "new-client"},
            {"fqdn": "other.netbird.selfhosted"},
        ):
            with patch.dict(self.status, change), self.assertRaises(ValueError):
                self.run_guest()
        for field in ("wt", "dns", "domain"):
            with patch.object(self, field, "wrong"), self.assertRaises(ValueError):
                self.run_guest()
        self.assertEqual(self.enrollments, 1)

    def test_concurrent_credential_and_anonymous_pipe(self):
        with (self.state / "lock").open("a") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                self.run_guest(first)
        self.assertEqual(self.enrollments, 0)
        size = native_command(
            sys.executable,
            "-I",
            "-B",
            "-c",
            "import sys; data = open('/dev/stdin', 'rb').read(); "
            "assert data.decode() not in str(sys.argv); print(len(data))",
            secret=first["setupKey"].encode(),
        )
        self.assertEqual(int(size), len(first["setupKey"]))

    def test_socket_protocol(self):
        # macOS uses LOCAL_PEERCRED. Exercise actual kernel credentials and
        # map the fixture process to root on the server side of this pair.
        native_uid = guest.peer_uid

        def peer_uid(sock):
            if hasattr(socket, "SO_PEERCRED"):
                uid = native_uid(sock)
            else:
                uid = struct.unpack("II", sock.getsockopt(0, socket.LOCAL_PEERCRED, 128)[:8])[1]
            self.assertEqual(uid, os.getuid())
            return 0 if sock.getpeername() else 1001

        with (
            socket.socket(socket.AF_UNIX) as listener,
            patch.object(guest, "peer_uid", peer_uid),
            patch.object(guest.pwd, "getpwnam") as account,
            patch.object(os, "getgrouplist", return_value=[1001]),
        ):
            account.return_value.pw_uid = 1001
            listener.bind(guest.SOCKET)
            listener.listen()
            listener.settimeout(3)
            errors = []

            def handle():
                try:
                    conn, _ = listener.accept()
                    with conn:
                        guest.serve(conn, "worker", target["owner"])
                except Exception as error:
                    errors.append(type(error).__name__)

            for args, payload, expected in (
                (["--check"], b"", target["owner"]),
                ([], json.dumps(first).encode() + b"\n", proof),
                (["--check"], b"", target["owner"]),
                ([], json.dumps(target).encode() + b"\n", proof),
            ):
                worker = threading.Thread(target=handle)
                worker.start()
                output = io.StringIO()
                with redirect_stdout(output):
                    guest.run(args, io.BytesIO(payload))
                self.assertEqual(output.getvalue().count("\n"), 1)
                if args:
                    self.assertEqual(output.getvalue(), expected + "\n")
                else:
                    self.assertEqual(json.loads(output.getvalue()), expected)
                worker.join(timeout=3)
                self.assertEqual(errors, [])
            account.return_value.pw_uid = 999
            with patch.object(guest, "peer_uid", return_value=1001):
                with self.assertRaises(ValueError):
                    guest.serve(listener, "worker", target["owner"])
        for invalid in (b"", b"{}\n{}\n", b"x" * (guest.LIMIT + 1)):
            with self.assertRaises(ValueError):
                guest.read_line(io.BytesIO(invalid))


if __name__ == "__main__":
    unittest.main(verbosity=2)
