import {
  leaseRemotePorts,
  toolPackMountPath,
  type LeaseDesktopProtocol,
} from "@hitchlet/contracts";
import { remoteVncToolId } from "@hitchlet/contracts/internal";
import type { DockerAllocationRuntime } from "@hitchlet/provider-docker";

const legacySshDirectory = "/run/hitchlet-consumer-remote";
const vncPack = toolPackMountPath(remoteVncToolId);
const sshSetup = String.raw`
set -eu
base=/dev/shm/hitchlet-ssh
action=$1
secret=$2
workload_gid=$(getent passwd 1000 | cut -d : -f 4)
[ -n "$workload_gid" ] || workload_gid=1000
as_workload() { setpriv --reuid=1000 --regid="$workload_gid" --clear-groups "$@"; }
daemon=/usr/sbin/sshd
lock_state() {
  test ! -L "$1"
  test "$(stat -c '%u:%a' "$1")" = "0:755"
  exec 9>"$1/ssh.lock"
  flock 9
}
stop_service() (
  directory=$1
  [ -d "$directory" ] || exit 0
  lock_state "$directory"
  pid="$directory/ssh-user/sshd.pid"
  if [ -f "$pid" ]; then
    as_workload start-stop-daemon --stop --oknodo --retry TERM/5/KILL/2 --pidfile "$pid" --exec "$daemon" >/dev/null
    rm -f "$pid"
  fi
  rm -f "$directory/authorized_keys" "$directory/sshd_config" "$directory/host-key" \
    "$directory/host-key.pub" "$directory/ssh.log" "$directory/packages.log"
)
stop_service "${legacySshDirectory}"
if [ "$action" = stop ]; then
  stop_service "$base"
  exit 0
fi
mkdir -m 0755 "$base" 2>/dev/null || :
lock_state "$base"
pid="$base/ssh-user/sshd.pid"
if [ ! -x "$daemon" ]; then
  if ! command -v apt-get >/dev/null; then
    printf 'unsupported_image\n'
    exit 0
  fi
  export DEBIAN_FRONTEND=noninteractive
  apt-get update >"$base/packages.log" 2>&1
  apt-get install -y --no-install-recommends openssh-server >>"$base/packages.log" 2>&1
fi
user=$(getent passwd 1000 | cut -d : -f 1)
if [ -z "$user" ]; then
  useradd --uid 1000 --create-home --shell /bin/sh hitchlet-remote
  user=hitchlet-remote
fi
mkdir -p /run/sshd "$base/ssh-user"
chmod 755 /run/sshd
mode=$(id -g "$user")
if [ ! -f "$base/host-key" ]; then ssh-keygen -q -t ed25519 -N '' -f "$base/host-key"; fi
touch "$base/ssh.log"
chown 1000:"$mode" "$base/ssh-user" "$base/host-key" "$base/ssh.log"
chmod 700 "$base/ssh-user"
printf '%s\n' "$secret" >"$base/authorized_keys"
chmod 644 "$base/authorized_keys"
cat >"$base/sshd_config" <<CONFIG
Port ${leaseRemotePorts.ssh}
HostKey $base/host-key
PidFile $pid
AuthorizedKeysFile none
AuthorizedKeysCommand /bin/cat $base/authorized_keys
AuthorizedKeysCommandUser $user
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
UsePAM no
AllowUsers $user
CONFIG
if ! as_workload start-stop-daemon --status --pidfile "$pid" --exec "$daemon" >/dev/null 2>&1; then
  setpriv --reuid=1000 --regid="$mode" --init-groups "$daemon" -f "$base/sshd_config" -E "$base/ssh.log" 9>&-
fi
printf '%s\n' "$user"
ssh-keygen -lf "$base/host-key.pub" | awk '{print $2}'
`;

const vncSetup = String.raw`
set -eu
base=/dev/shm/hitchlet-vnc
action=$1
secret=$2
pack=$3
supervisor="$pack/bin/desktop-supervisor"
desktop="$base/vnc"
state="$desktop/state"
pid="$base/vnc.pid"
if [ "$action" = stop ] && [ ! -d "$base" ]; then exit 0; fi
mkdir -m 0755 "$base" 2>/dev/null || :
test ! -L "$base"
test "$(stat -c '%u:%a' "$base")" = "0:755"
mkdir -p "$desktop"
exec 9>"$base/vnc.lock"
flock 9
workload_gid=$(getent passwd 1000 | cut -d : -f 4)
[ -n "$workload_gid" ] || workload_gid=1000
as_workload() { setpriv --reuid=1000 --regid="$workload_gid" --clear-groups "$@"; }
running() {
  as_workload start-stop-daemon --status --pidfile "$pid" --exec "$supervisor" >/dev/null 2>&1
}
if [ "$action" = stop ]; then
  if [ -f "$pid" ]; then
    as_workload start-stop-daemon --stop --oknodo --retry TERM/8 --pidfile "$pid" --exec "$supervisor" >/dev/null
    rm -f "$pid"
  fi
  if [ -d "$state" ]; then
    as_workload find "$state" -mindepth 1 -delete
    rmdir "$state"
  fi
  rm -f "$desktop/password" "$base/desktop.log"
  exit 0
fi

test -x "$supervisor"
user=$(getent passwd 1000 | cut -d : -f 1)
if [ -z "$user" ]; then
  useradd --uid 1000 --create-home --shell /bin/sh hitchlet-remote
  user=hitchlet-remote
fi
mode=$(id -g "$user")
home=$(getent passwd "$user" | cut -d : -f 6)
test -d "$home" || home=/
install -d -m 0700 -o 1000 -g "$mode" "$state"
umask 077
printf '%s\n' "$secret" | "$pack/bin/tigervncpasswd" -f >"$desktop/password"
chown 1000:"$mode" "$desktop/password"
if ! running; then
  as_workload rm -f "$state/ready"
  touch "$base/desktop.log"
  chown 1000:"$mode" "$base/desktop.log"
  if [ ! -d /tmp/.X11-unix ]; then install -d -m 1777 /tmp/.X11-unix; fi
  HOME="$home" start-stop-daemon --start --background --make-pidfile --pidfile "$pid" \
    --chuid "$user:$mode" --chdir "$home" --output "$base/desktop.log" --exec "$supervisor" -- \
    "$pack/bin/desktop-session" :86 ${leaseRemotePorts.vnc} no "$desktop/password" "$state" 1024x768 9>&-
fi
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if running && test -f "$state/ready"; then
    printf '%s\n' "$user"
    exit 0
  fi
  sleep 1
done
exit 1
`;

export class DockerDesktop {
  constructor(
    private readonly runtime: Pick<
      DockerAllocationRuntime,
      "command" | "isRunning" | "hasArchiveEntry"
    >,
    private readonly containerId: string,
  ) {}
  async open(
    protocol: LeaseDesktopProtocol,
    credential: string,
    pack?: string,
  ) {
    if (protocol === "vnc" && pack !== vncPack)
      throw new Error("VNC pack mount does not match the desktop service");
    const output = await this.runtime.command(
      this.containerId,
      [
        "/bin/sh",
        "-ec",
        protocol === "vnc" ? vncSetup : sshSetup,
        "hitchlet-remote",
        "start",
        credential,
        vncPack,
      ],
      protocol === "vnc" ? 20_000 : 240_000,
    );
    if (output === "unsupported_image") return undefined;
    const [username, fingerprint] = output.split(/\r?\n/u);
    if (
      !username ||
      (protocol === "ssh" && !fingerprint?.startsWith("SHA256:"))
    )
      throw new Error("Container service did not return its identity");
    return { username, fingerprint: fingerprint ?? null };
  }
  async close(protocol: LeaseDesktopProtocol) {
    if (!(await this.runtime.isRunning(this.containerId))) {
      // The stopped container has discarded its tmpfs. Older SSH state can still
      // be present in the writable layer and must be removed once it runs again.
      if (
        protocol === "ssh" &&
        (
          await Promise.all(
            ["authorized_keys", "host-key", "sshd_config"].map((file) =>
              this.runtime.hasArchiveEntry(
                this.containerId,
                legacySshDirectory + "/" + file,
              ),
            ),
          )
        ).some(Boolean)
      )
        throw new Error("Stopped container still has SSH files to remove");
      return;
    }
    await this.runtime.command(
      this.containerId,
      [
        "/bin/sh",
        "-ec",
        protocol === "vnc" ? vncSetup : sshSetup,
        "hitchlet-remote",
        "stop",
        "",
        vncPack,
      ],
      30_000,
    );
  }
}
