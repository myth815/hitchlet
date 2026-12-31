import { isIPv4 } from "node:net";
import { createHash } from "node:crypto";
import {
  assertExitStatus,
  exitFilter,
  privateRoute,
  type ExitPolicy,
} from "./project-exit.js";
import type {
  NetworkDenyRule,
  ProjectEndpoint,
} from "@hitchlet/execution-contract";
import type { PeerIO } from "./project-peer.js";
import { dockerObject as obj } from "./docker-inspection.js";

type Transport = NonNullable<ProjectEndpoint["isolated"]>;
function verify(condition: unknown): asserts condition {
  if (!condition) throw Error("Isolated project endpoint readback mismatch");
}

// Only the separately owned endpoint receives native transport packets.
export function transportSpec(t: Transport, origin: URL) {
  const { port, remoteIpv4, bindIpv4 } = t;
  verify(
    isIPv4(remoteIpv4) &&
      isIPv4(origin.hostname) &&
      Number.isInteger(port) &&
      port >= 1024 &&
      port <= 65535,
  );
  if (bindIpv4 !== undefined)
    verify(
      isIPv4(bindIpv4) && bindIpv4 !== "0.0.0.0" && bindIpv4 !== remoteIpv4,
    );
  const first = t.remotePort ?? port,
    last = t.remotePortEnd ?? first;
  verify(
    Number.isInteger(first) &&
      Number.isInteger(last) &&
      first >= 1024 &&
      first <= last &&
      last <= 65535,
  );
  const destination = first === last ? String(first) : first + ":" + last;
  const udp = port + "/udp";
  const guard = [
    // A restarted peer may receive frames before the workload route exists.
    "iptables -w -t raw -I PREROUTING -i wt0 -j DROP",
    "iptables -w -t raw -I PREROUTING -i app0 -j DROP",
    "iptables -w -t raw -A OUTPUT -o eth0 -p tcp -d " +
      origin.hostname +
      " --dport " +
      (origin.port || (origin.protocol === "https:" ? "443" : "80")) +
      " -j ACCEPT",
    "iptables -w -t raw -A OUTPUT -o eth0 -p udp -d " +
      remoteIpv4 +
      "/32 --dport " +
      destination +
      " -j ACCEPT",
    "iptables -w -t raw -A OUTPUT -o eth0 -j DROP",
    "iptables -w -t raw -A PREROUTING -i eth0 -p udp --dport " +
      port +
      " ! -s " +
      remoteIpv4 +
      "/32 -j DROP",
    'exec netbird "$@"',
  ].join("\n");
  return {
    container: {
      Entrypoint: ["sh", "-ec", guard, "netbird-guard"],
      Env: ["NB_WG_KERNEL_DISABLED=true"],
      ...(bindIpv4 && { ExposedPorts: { [udp]: {} } }),
    },
    host: {
      NetworkMode: "bridge",
      CapDrop: ["ALL"],
      // iptables needs a raw socket for NetBird's multi-peer ipset rules.
      CapAdd: ["NET_ADMIN", "NET_RAW"],
      Sysctls: {
        "net.ipv4.ip_forward": "1",
        "net.ipv4.conf.default.accept_local": "1",
        "net.ipv4.conf.default.rp_filter": "0",
        "net.ipv4.conf.all.rp_filter": "0",
      },
      ...(bindIpv4 && {
        PortBindings: { [udp]: [{ HostIp: bindIpv4, HostPort: String(port) }] },
      }),
    },
  };
}
export async function checkBinding(io: PeerIO, id: string, t: Transport) {
  const d = await io.request("GET", "containers/" + id + "/json");
  const host = obj(d.HostConfig);
  verify(
    d.Id === id &&
      obj(d.State).Running === true &&
      host.NetworkMode === "bridge" &&
      host.Privileged === false &&
      JSON.stringify(host.CapDrop) === '["ALL"]' &&
      JSON.stringify(host.CapAdd) === '["NET_ADMIN","NET_RAW"]',
  );
  for (const map of [host.PortBindings, obj(d.NetworkSettings).Ports]) {
    const entries = Object.entries(obj(map)).filter(([, v]) => v !== null);
    if (!t.bindIpv4) {
      verify(entries.length === 0);
      continue;
    }
    const bindings = entries[0]?.[1];
    verify(
      entries.length === 1 &&
        entries[0]?.[0] === t.port + "/udp" &&
        Array.isArray(bindings) &&
        bindings.length === 1 &&
        obj(bindings[0]).HostIp === t.bindIpv4 &&
        obj(bindings[0]).HostPort === String(t.port),
    );
  }
}

type Run = (io: PeerIO, id: string, ...args: string[]) => Promise<string>;
// Check the route and primary resolver before releasing a live replacement.
// The same readback covers a completed wire whose last reply was lost.
export async function verifyExit(
  io: PeerIO,
  run: Run,
  id: string,
  own: string,
  policy: ExitPolicy,
) {
  verify(isIPv4(own));
  const net = own.split(".").slice(0, 2).join(".") + ".0.0/16";
  // NetBird, not the workload sharing its overlay address, originates the
  // upstream DNS query. All other project and public replies still go to app0.
  await run(
    io,
    id,
    "sh",
    "-ec",
    `${exitFilter(net, policy, true)}
${privateRoute(policy, own, true)}
ip -4 route get ${own} from ${policy.address} iif wt0 ipproto udp sport 53 | grep -Fq "dev lo"
ip -4 route get ${own} from 192.0.2.1 iif wt0 | grep -Fq "dev app0"
ip -4 route get 192.0.2.1 from ${own} iif app0 | grep -Fq "dev wt0"`,
  );
  const status = await run(io, id, "netbird", "status", "--json");
  assertExitStatus(
    obj(JSON.parse(status)),
    policy.address,
    policy.privateNetwork,
    policy.projectResolver,
  );
}
// NetBird can report Connected before it has replaced Docker's inherited resolver.
export function projectResolver(
  own: string,
  dns: string | undefined,
): dns is string {
  return (
    dns !== undefined &&
    isIPv4(dns) &&
    isIPv4(own) &&
    own.startsWith("100.") &&
    Number(own.split(".")[1]) >= 64 &&
    Number(own.split(".")[1]) < 128 &&
    dns.startsWith(own.split(".").slice(0, 2).join(".") + ".")
  );
}

// The short-lived helper owns no host mounts. Only the original peer can unseal the link.
export async function wireProject(
  io: PeerIO,
  run: Run,
  id: string,
  cid: string,
  own: string,
  image: string,
  active: () => Promise<void>,
  labels: Record<string, string>,
  retained?: string,
  replacement = false,
  exitPolicy?: ExitPolicy,
  deviceRelay = false,
  pendingStart?: () => Promise<void>,
) {
  const end = (...argv: string[]) => run(io, id, ...argv);
  const s = obj(JSON.parse(await end("netbird", "status", "--json")));
  const dns = (await end("cat", "/etc/resolv.conf")).match(
    /^nameserver\s+(\S+)/m,
  )?.[1];
  verify(s.netbirdIp === own + "/16" && projectResolver(own, dns));
  const net = own.split(".").slice(0, 2).join(".") + ".0.0/16";
  verify((await end("ip", "route", "get", dns)).includes("dev wt0"));
  const get = (c: string) => io.request("GET", "containers/" + c + "/json");
  const w = await get(cid),
    p = await get(id);
  verify(
    w.Id === cid &&
      p.Id === id &&
      obj(w.State).Running &&
      obj(p.State).Running &&
      obj(obj(p.Config).Labels)["io.hitchlet.project-peer.workload"] === cid,
  );
  // Only replies from the selected Internet path may originate outside the overlay.
  const reply = exitPolicy
    ? " -m conntrack ! --ctstate ESTABLISHED,RELATED"
    : "";
  // An internal group bridge has no default route. Without a return route for
  // the veth neighbour, ARP replies fail after the initial cache entry ages.
  const group = obj(obj(w.Config).Labels)["io.hitchlet.member"] === "workload";
  // A TCP listener in the old peer namespace can outlive its container.
  // Tag the workload half without disclosing Docker or allocation IDs.
  const linkOwner = deviceRelay
    ? "hitchlet-" +
      createHash("sha256")
        .update(
          JSON.stringify([
            cid,
            labels["io.hitchlet.project-peer.installation"],
            labels["io.hitchlet.project-peer.allocation"],
            labels["io.hitchlet.project-peer.generation"],
          ]),
        )
        .digest("hex")
        .slice(0, 32)
    : undefined;
  const script = `test "$(cat /proc/1/comm)" = netbird
grep -q 'CapEff:.*0000000000001000$' /proc/self/status
ip link show project0${linkOwner ? `\nip link set dev project0 alias ${linkOwner}` : ""}
ip link set project0 mtu 1280
ip addr add ${own}/32 dev project0
${retained ? 'ip route show | grep -F "unreachable ' + net + ' "' : "ip route add unreachable " + net + " metric 65000"}
iptables -w -t raw ${retained ? "-C" : "-I"} OUTPUT -d 127.0.0.11 -j DROP
iptables -w ${retained ? "-C" : "-I"} INPUT -i project0 ! -s ${net}${reply} -j DROP
echo nameserver ${dns} >/etc/resolv.conf
ip link set project0 up
${
  group
    ? `ip route add 169.254.26.1/32 dev project0 scope link src ${own}
ip route get 169.254.26.1 | grep -F 'dev project0'`
    : ""
}
ip route add ${net} via 169.254.26.1 dev project0 onlink src ${own}
${
  group
    ? `ip route get ${dns} | grep -F 'dev project0'
grep -Fx 'nameserver ${dns}' /etc/resolv.conf`
    : ""
}
${
  exitPolicy
    ? `test "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6)" = 1
test "$(cat /proc/sys/net/ipv6/conf/project0/disable_ipv6)" = 1
iptables -w -t raw ${retained ? "-C" : "-I"} OUTPUT ! -o project0 ! -d 127.0.0.0/8 -j DROP
# A service calling its own project name routes locally, even with an exit.
ip -4 route get ${own} | grep -Fq 'dev lo'
iptables -w -t raw -C OUTPUT -o lo -d ${own}/32 -j ACCEPT 2>/dev/null || iptables -w -t raw -I OUTPUT -o lo -d ${own}/32 -j ACCEPT
${retained ? 'ip route show | grep -F "unreachable default "' : "ip route add unreachable default metric 65000"}
ip route replace default via 169.254.26.1 dev project0 onlink src ${own}
ip -4 route get 192.0.2.1 | grep -F "dev project0"`
    : ""
}`;
  await active();
  const mode = "container:" + cid,
    pid = "container:" + id;
  if (pendingStart) verify(retained && !replacement && exitPolicy);
  const h =
    retained ??
    (
      await io.request(
        "POST",
        "containers/create?name=hitchlet-wire-" + cid,
        wireSpec(image, labels, cid, id),
      )
    ).Id;

  verify(typeof h === "string" && /^[0-9a-f]{64}$/.test(h) && io.observed);
  const created = await get(h);
  verify(
    created.Id === h &&
      created.Name === "/hitchlet-wire-" + cid &&
      Object.entries(labels).every(
        ([k, v]) => obj(obj(created.Config).Labels)[k] === v,
      ),
  );
  const config = obj(created.Config),
    spec = obj(created.HostConfig);
  verify(
    config.Image === image &&
      created.Image === p.Image &&
      JSON.stringify(config.Entrypoint) === '["sleep","30"]' &&
      (!config.Cmd || JSON.stringify(config.Cmd) === "[]") &&
      spec.NetworkMode === mode &&
      spec.PidMode === pid &&
      spec.Privileged === false &&
      Array.isArray(created.Mounts) &&
      created.Mounts.length === 0 &&
      JSON.stringify(spec.CapDrop) === '["ALL"]' &&
      JSON.stringify(spec.CapAdd) === '["NET_ADMIN"]' &&
      Array.isArray(spec.SecurityOpt) &&
      spec.SecurityOpt.includes("no-new-privileges") &&
      obj(created.State).Status ===
        (retained && !replacement ? "exited" : "created"),
  );
  await io.observed(id, h);
  // Only the original waiting launcher can finish a prepared, still sealed link.
  // No helper is restarted and no live, revoked or partial link is reopened.
  if (pendingStart) {
    await pendingStart();
    return open();
  }
  try {
    await active();
    await io.request("POST", "containers/" + h + "/start");
    const m = await get(h),
      host = obj(m.HostConfig);
    verify(
      m.Id === h &&
        obj(m.State).Running &&
        m.ResolvConfPath === w.ResolvConfPath &&
        host.NetworkMode === mode &&
        host.PidMode === pid,
    );
    verify(
      obj(m.Config).Image === image &&
        m.Image === p.Image &&
        host.Privileged === false &&
        Array.isArray(m.Mounts) &&
        m.Mounts.length === 0,
    );
    verify(
      JSON.stringify(host.CapAdd) === '["NET_ADMIN"]' &&
        JSON.stringify(host.CapDrop) === '["ALL"]',
    );
    verify(
      Array.isArray(host.SecurityOpt) &&
        host.SecurityOpt.includes("no-new-privileges"),
    );
    // resumePeer has already proved the prior endpoint exited or was
    // removed. The retained helper sees only this workload's network and
    // the new peer's PID namespace. Never delete a live or foreign link.
    if (retained && linkOwner) {
      await active();
      await run(
        io,
        h,
        "sh",
        "-ec",
        `if ip link show dev project0 >/dev/null 2>&1; then
  test "$(cat /proc/1/comm)" = netbird
  current=$(cat /proc/1/net/dev)
  case "$current" in *app0:*) exit 1 ;; esac
  test "$(cat /sys/class/net/project0/ifalias)" = "${linkOwner}"
  ip -d -o link show dev project0 type veth | grep -q "project0@"
  ip -4 -o addr show dev project0 | grep -Fq " inet ${own}/32 "
  ip route show | grep -Fq "unreachable ${net} "
  iptables -w -C INPUT -i project0 ! -s ${net}${reply} -j DROP
  ip link delete dev project0 || ! ip link show dev project0 >/dev/null 2>&1
fi`,
      );
    }
    await active();
    await end(
      "sh",
      "-ec",
      `pid=""
for f in /proc/[0-9]*/comm; do
  test "$(cat "$f" 2>/dev/null || true)" = sleep || continue
  ref=$(dirname "$f")
  cg=$(sed -n "s|^0::/||p" "$ref/cgroup")
  case "$cg" in "docker/$1"|"system.slice/docker-$1.scope") ;; *) continue ;; esac
  test -z "$pid"
  pid=$(basename "$ref")
done
test -n "$pid" && test "$pid" -gt 1 || exit 1
ip link add app0 type veth peer name project0 netns "$pid"`,
      "wire",
      h,
    );
    await active();
    await run(io, h, "sh", "-ec", script);
  } finally {
    // Keep the single journaled ID dormant. Recovery never creates another helper.
    await io.request("POST", "containers/" + h + "/kill", undefined, [409]);
  }
  verify(obj((await get(h)).State).Status === "exited");
  async function current() {
    await active();
    for (const initial of [p, w]) {
      const detail = await get(String(initial.Id));
      verify(
        obj(detail.State).Running &&
          obj(detail.State).StartedAt === obj(initial.State).StartedAt,
      );
    }
  }
  await current();
  await end(
    "sh",
    "-ec",
    `test "$(cat /proc/sys/net/ipv4/conf/app0/accept_local)" = 1
test "$(cat /proc/sys/net/ipv4/conf/app0/rp_filter)" = 0
ip link set app0 mtu 1280
ip addr add 169.254.26.1/32 dev app0
iptables -w -I FORWARD -i app0 -j DROP
iptables -w -I FORWARD -o app0 -j DROP
ip rule add pref 2 lookup local
ip rule add pref 1 iif wt0 to ${own}/32 lookup 126
ip rule del pref 0 lookup local
${exitPolicy ? `ip rule add pref 0 from ${exitPolicy.address}/32 to ${own}/32 iif wt0 ipproto udp sport 53 lookup local` : ""}
${exitPolicy ? privateRoute(exitPolicy, own, false) : ""}
iptables -w -I INPUT -i app0 -j DROP
iptables -w -I FORWARD -i app0 ! -o wt0 -j DROP
iptables -w -I FORWARD -o app0 ! -i wt0 -j DROP
iptables -w -I FORWARD -i app0 ! -s ${own} -j DROP
iptables -w -I FORWARD -o app0 ! -d ${own} -j DROP
${exitPolicy ? exitFilter(net, exitPolicy, false) : `iptables -w -I FORWARD -i app0 ! -d ${net} -j DROP`}
iptables -w -I FORWARD -o app0 ! -s ${net}${reply} -j DROP
ip rule
iptables -S FORWARD
ip link set app0 up
ip route add table 126 ${own}/32 dev app0
ip route show table 126
`,
  );
  await open();
  async function open() {
    await active();
    await end(
      "sh",
      "-ec",
      `iptables -w -t raw -C PREROUTING -i wt0 -j DROP
iptables -w -t raw -C PREROUTING -i app0 -j DROP
iptables -w -C FORWARD -i app0 -j DROP
iptables -w -C FORWARD -o app0 -j DROP
iptables -w -C INPUT -i app0 -j DROP
iptables -w -C FORWARD -i app0 ! -o wt0 -j DROP
iptables -w -C FORWARD -o app0 ! -i wt0 -j DROP
iptables -w -C FORWARD -i app0 ! -s ${own} -j DROP
iptables -w -C FORWARD -o app0 ! -d ${own} -j DROP
${exitPolicy ? "" : `iptables -w -C FORWARD -i app0 ! -d ${net} -j DROP`}
iptables -w -C FORWARD -o app0 ! -s ${net}${reply} -j DROP
ip route show table 126 | grep -F "${own} dev app0"
ip rule | grep -F 'iif wt0 lookup 126'
ip route get ${dns} | grep -F 'dev wt0'`,
    );
    await active();
    if (exitPolicy) await verifyExit(io, run, id, own, exitPolicy);
    await pendingStart?.();
    await current();
    await active();
    await end(
      "sh",
      "-ec",
      `iptables -w -D FORWARD -o app0 -j DROP
iptables -w -D FORWARD -i app0 -j DROP
iptables -w -t raw -D PREROUTING -i wt0 -j DROP
iptables -w -t raw -D PREROUTING -i app0 -j DROP`,
    );
  }
}

export function wireSpec(
  image: string,
  labels: Record<string, string>,
  cid: string,
  id: string,
) {
  const mode = "container:" + cid,
    pid = "container:" + id;
  return {
    Image: image,
    Labels: labels,
    Entrypoint: ["sleep", "30"],
    Cmd: [],
    HostConfig: {
      NetworkMode: mode,
      RestartPolicy: { Name: "no" },
      PidMode: pid,
      CapDrop: ["ALL"],
      CapAdd: ["NET_ADMIN"],
      SecurityOpt: ["no-new-privileges"],
      LogConfig: { Type: "none" },
    },
  };
}
