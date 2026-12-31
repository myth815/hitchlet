import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type {
  NetworkDenyRule,
  ProjectEndpoint,
  ProjectProof,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import { assertExitStatus, assertProjectExit } from "./project-exit.js";
import { dockerObject as obj } from "./docker-inspection.js";

import {
  wireSpec,
  wireProject,
  projectResolver,
  verifyExit,
  transportSpec,
  checkBinding,
} from "./project-wire.js";
export const isolatedLabel = "io.hitchlet.project.mode";
export const isolatedMode = "isolated-v1";
export const stateLabel = "io.hitchlet.project.state";
const replacementLabel = "io.hitchlet.project.replacement";
export interface PeerIO {
  managementDenyRules?: readonly NetworkDenyRule[];
  inventory?(): Promise<unknown[]>;
  assertWaiting?(): Promise<void>;
  observed?(peerId: string, wireId?: string): Promise<void>;
  request(
    method: string,
    path: string,
    body?: unknown,
    allowed?: readonly number[],
  ): Promise<Record<string, unknown>>;
  startExec(
    id: string,
    stdin?: Buffer,
    beforeStart?: () => Promise<void>,
  ): Promise<string>;
}

const pinnedImage = /^(?:docker\.io\/)?netbirdio\/netbird@sha256:[a-f0-9]{64}$/;
function dockerId(id: unknown): string {
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id))
    throw new Error("Invalid Docker identifier");
  return id;
}
function name(cid: string) {
  return "hitchlet-peer-" + dockerId(cid);
}
function labels({ identity: i }: ProvisionPlan, cid: string) {
  return {
    "io.hitchlet.project-peer.workload": cid,
    "io.hitchlet.project-peer.installation": i.installationId,
    "io.hitchlet.project-peer.runtime": i.runtimeIdentityId,
    "io.hitchlet.project-peer.allocation": i.allocationId,
    "io.hitchlet.project-peer.generation": String(i.generation),
  };
}
export async function inspectPeer(
  io: PeerIO,
  plan: ProvisionPlan,
  cid: string,
) {
  const result = await io.request(
    "GET",
    "containers/" + name(cid) + "/json",
    undefined,
    [404],
  );
  if (!Object.keys(result).length) return;
  const config = obj(result.Config),
    actual = obj(config.Labels),
    host = obj(result.HostConfig),
    state = obj(result.State);
  const isolated = actual[isolatedLabel] === isolatedMode;
  if (
    result.Name !== "/" + name(cid) ||
    host.NetworkMode !== (isolated ? "bridge" : "container:" + cid) ||
    !Object.entries(labels(plan, cid)).every(([key, v]) => actual[key] === v) ||
    actual["io.hitchlet.allocation"] !== undefined
  )
    throw new Error("Project peer ownership mismatch");
  return {
    isolated,
    replacementId: actual[replacementLabel],
    stateId: actual[stateLabel],
    id: dockerId(result.Id),
    image: config.Image,
    resolver: result.ResolvConfPath,
    status: state.Status,
    running: state.Running === true && state.Status === "running",
    host,
  };
}
export async function inspectWire(
  io: PeerIO,
  plan: ProvisionPlan,
  cid: string,
  peerId?: string,
  expected?: { state: unknown; replacement: unknown },
) {
  const name = "hitchlet-wire-" + dockerId(cid);
  const detail = await io.request(
    "GET",
    "containers/" + name + "/json",
    undefined,
    [404],
  );
  if (!Object.keys(detail).length) return;
  const host = obj(detail.HostConfig),
    actual = obj(obj(detail.Config).Labels);
  if (
    detail.Name !== "/" + name ||
    (expected &&
      (actual[stateLabel] !== expected.state ||
        actual[replacementLabel] !== expected.replacement)) ||
    !peerId ||
    host.NetworkMode !== "container:" + cid ||
    host.PidMode !== "container:" + peerId ||
    actual[isolatedLabel] !== isolatedMode ||
    !Object.entries(labels(plan, cid)).every(([k, v]) => actual[k] === v)
  )
    throw Error("Project helper ownership mismatch");
  return dockerId(detail.Id);
}
async function verifyProjectLink(io: PeerIO, id: string, address: string) {
  if (!isIPv4(address)) throw Error("Invalid project address");
  await run(
    io,
    id,
    "sh",
    "-ec",
    `ip -o link show app0 | grep -F 'state UP'
ip route show table 126 | grep -F "$1 dev app0"
ip rule | grep -F 'iif wt0 lookup 126'
iptables -w -C INPUT -i app0 -j DROP
iptables -w -C FORWARD -i app0 ! -o wt0 -j DROP
iptables -w -C FORWARD -o app0 ! -i wt0 -j DROP
iptables -w -C FORWARD -i app0 ! -s "$1" -j DROP
iptables -w -C FORWARD -o app0 ! -d "$1" -j DROP
if iptables -w -C FORWARD -i app0 -j DROP 2>/dev/null || iptables -w -C FORWARD -o app0 -j DROP 2>/dev/null; then exit 1; fi`,
    "link",
    address,
  );
}
export async function checkPeer(io: PeerIO, plan: ProvisionPlan, cid: string) {
  if (!(await inspectPeer(io, plan, cid))?.running)
    throw new Error("Project peer unavailable");
}

export async function removePeer(io: PeerIO, plan: ProvisionPlan, cid: string) {
  const peer = await inspectPeer(io, plan, cid);
  if (!peer) return;
  await io.request(
    "DELETE",
    "containers/" + peer.id + "?force=1&v=1",
    undefined,
    [404],
  );
  if (await inspectPeer(io, plan, cid))
    throw new Error("Project peer still present");
}

function run(io: PeerIO, id: string, ...cmd: string[]) {
  return execute(io, id, cmd);
}
async function execute(io: PeerIO, id: string, Cmd: string[], stdin?: Buffer) {
  const created = await io.request("POST", "containers/" + id + "/exec", {
    Cmd,
    AttachStdout: true,
    AttachStderr: true,
    ...(stdin ? { AttachStdin: true, Tty: false } : { Tty: true }),
  });
  const execId = dockerId(created.Id);
  const text = await io.startExec(execId, stdin);
  for (let n = 0; n < 10; n++) {
    const status = await io.request("GET", "exec/" + execId + "/json");
    if (status.Running === false && status.ExitCode === 0)
      return text.replaceAll("\r\n", "\n");
    if (status.Running !== true) break;
    await delay(50);
  }
  throw new Error("Project peer command failed");
}

// The launcher is still blocking the workload. Only this peer cgroup may
// use the management exception and Docker's embedded resolver.
const guard = [
  'cg=$(sed -n "s|^0::/||p" /proc/self/cgroup)',
  'case "$cg" in "docker/$1"|"system.slice/docker-$1.scope") ;; *) exit 1 ;; esac',
  'ipt() { iptables -w 3 -t raw "$@"; }',
  "rules() {",
  '  ipt "$1" HITCHLET_PEER -m cgroup --path "$cg" -j RETURN',
  '  ipt "$1" HITCHLET_PEER -d "$2/32" -p tcp --dport "$3" -j DROP',
  '  ipt "$1" HITCHLET_PEER -d 127.0.0.11/32 -j DROP',
  '  ipt "$1" HITCHLET_PEER -j RETURN',
  "}",
  'if [ "$4" = install ]; then',
  "  ipt -N HITCHLET_PEER",
  '  rules -A "$2" "$3"',
  "  ipt -I OUTPUT 1 -j HITCHLET_PEER",
  "fi",
  'rules -C "$2" "$3"',
  'test "$(ipt -S OUTPUT | sed -n 2p)" = "-A OUTPUT -j HITCHLET_PEER"',
  "chain=$(ipt -S HITCHLET_PEER)",
  'test "$(echo "$chain" | wc -l)" -eq 5',
  'echo "$chain" | sed -n 2p | grep -q " -m cgroup .* -j RETURN$"',
  'echo "$chain" | sed -n 5p | grep -qx -- "-A HITCHLET_PEER -j RETURN"',
].join("\n");

async function login(
  io: PeerIO,
  id: string,
  plan: ProvisionPlan,
  cid: string,
  endpoint: ProjectEndpoint,
  active: () => Promise<void>,
) {
  await active();
  let key: Buffer | undefined;
  try {
    const token = await endpoint.enroll(
      cid,
      plan.identity.allocationId,
      plan.identity.generation,
    );
    if (!token || /[\r\n\0]/.test(token)) throw new Error("Invalid setup key");
    key = Buffer.from(token + "\n");
    await active();
    // A single line completes login without waiting for EOF on the upgraded socket.
    await execute(
      io,
      id,
      [
        "sh",
        "-ec",
        'IFS= read -r key; printf "%s" "$key" | netbird up "$@" --setup-key-file /dev/stdin >/dev/null 2>&1',
        "enroll",
        ...(endpoint.exit ? [] : ["--disable-client-routes"]),
        "--disable-server-routes",
        "--hostname",
        endpoint.hostname,
        "--management-url",
        endpoint.deviceService?.origin ?? endpoint.origin,
        ...(endpoint.isolated
          ? [
              "--wireguard-port",
              String(endpoint.isolated.port),
              "--extra-iface-blacklist",
              "app0",
              ...(endpoint.isolated.bindIpv4
                ? ["--external-ip-map", endpoint.isolated.bindIpv4 + "/eth0"]
                : []),
            ]
          : []),
      ],
      key,
    );
  } catch {
    // Never propagate enrollment material or arbitrary client output.
    throw new Error("Project peer enrollment failed");
  } finally {
    key?.fill(0);
  }
}

// NetBird announces signal and relay addresses after enrollment. This
// adapter supports one combined TLS origin. STUN is a separate UDP hint.
export function deviceServiceStatus(
  s: Record<string, unknown>,
  origin: URL,
): boolean {
  const signal = obj(s.signal).url;
  const details = obj(s.relays).details;
  if (typeof signal !== "string" || !Array.isArray(details)) return false;
  try {
    if (new URL(signal).origin !== origin.origin) return false;
    let found = false;
    for (const entry of details) {
      const uri = obj(entry).uri;
      if (typeof uri !== "string") return false;
      const target = new URL(uri);
      if (target.protocol === "stun:") continue;
      if (
        target.protocol !== "rels:" ||
        target.username ||
        target.password ||
        target.hostname.toLowerCase() !== origin.hostname ||
        (target.port || "443") !== (origin.port || "443")
      )
        return false;
      found = true;
    }
    return found;
  } catch {
    return false;
  }
}

async function proof(
  io: PeerIO,
  id: string,
  origin: URL,
  isolated: boolean,
  exit: ProjectEndpoint["exit"],
  deviceService: boolean,
): Promise<ProjectProof | "connecting"> {
  const s = obj(JSON.parse(await run(io, id, "netbird", "status", "--json")));
  const management = obj(s.management);
  const address = String(s.netbirdIp).split("/")[0]!;
  if (
    typeof management.url !== "string" ||
    new URL(management.url).origin !== origin.origin
  )
    throw new Error("Project peer management origin mismatch");
  if (s.daemonStatus === "Connecting" && management.connected === false)
    return "connecting";
  if (
    management.connected !== true ||
    obj(s.signal).connected !== true ||
    (deviceService && !deviceServiceStatus(s, origin)) ||
    !isIPv4(address) ||
    typeof s.fqdn !== "string" ||
    !s.fqdn ||
    typeof s.publicKey !== "string" ||
    !s.publicKey
  )
    throw new Error("Project peer not connected");
  if (exit) {
    assertExitStatus(
      s,
      exit.address,
      exit.privateNetwork,
      exit.projectResolver,
    );
    await run(
      io,
      id,
      "sh",
      "-ec",
      "ip -4 route show table netbird default | grep -E '^default dev wt0( |$)'",
    );
  }
  const iface = await run(io, id, "ip", "-4", "addr", "show", "dev", "wt0");
  const resolver = await run(io, id, "cat", "/etc/resolv.conf");
  const servers = Array.from(
    resolver.matchAll(/^\s*nameserver\s+(\S+)/gm),
    (m) => m[1],
  );
  if (
    !iface.includes("inet " + address + "/") ||
    servers.length !== 1 ||
    (isolated ? !projectResolver(address, servers[0]) : servers[0] !== address)
  )
    throw new Error("Project peer network not ready");
  return { peerContainerId: id, address, fqdn: s.fqdn, publicKey: s.publicKey };
}

export async function preparePeer(
  io: PeerIO,
  plan: ProvisionPlan,
  cid: string,
  endpoint: ProjectEndpoint,
  assertActive: () => Promise<void>,
  resume?: { peerId: string; wireId: string; replacement?: string },
  stateId?: string,
) {
  assertProjectExit(plan, endpoint);
  const origin = new URL(endpoint.origin);
  const serviceOrigin = new URL(
    endpoint.deviceService?.origin ?? endpoint.origin,
  );
  if (
    endpoint.deviceService &&
    (!endpoint.isolated ||
      origin.hostname !== "127.0.0.1" ||
      origin.protocol !== "https:" ||
      serviceOrigin.protocol !== "https:" ||
      serviceOrigin.origin !== endpoint.deviceService.origin ||
      origin.port !== serviceOrigin.port)
  )
    throw Error("Invalid project device service");
  if (
    !pinnedImage.test(endpoint.image) ||
    !isIPv4(origin.hostname) ||
    !["http:", "https:"].includes(origin.protocol) ||
    origin.origin !== endpoint.origin ||
    !endpoint.hostname
  )
    throw new Error("Invalid project peer configuration");
  const port = origin.port || (origin.protocol === "https:" ? "443" : "80");
  await assertActive();
  const transport = endpoint.isolated
    ? transportSpec(endpoint.isolated, origin)
    : undefined;
  const owner = {
    ...labels(plan, cid),
    ...(stateId && { [stateLabel]: stateId, [isolatedLabel]: isolatedMode }),
  };
  let peer = await inspectPeer(io, plan, cid);
  if (
    resume &&
    (!peer ||
      !transport ||
      peer.id !== resume.peerId ||
      peer.status !== (resume.replacement ? "created" : "exited") ||
      (await inspectWire(io, plan, cid, peer.id)) !== resume.wireId)
  )
    throw Error("Original project resources unavailable");
  if (!peer) {
    await assertActive();
    if (
      stateId &&
      Object.keys(
        await io.request("GET", "volumes/" + volumeName(cid), undefined, [404]),
      ).length
    )
      throw Error("State name occupied");
    const result = await io.request(
      "POST",
      "containers/create?name=" + name(cid),
      peerSpec(endpoint, cid, transport, owner),
    );
    peer = await inspectPeer(io, plan, cid);
    if (peer?.id !== dockerId(result.Id))
      throw new Error("Project peer create mismatch");
  }
  if (
    peer.isolated !== !!transport ||
    peer.image !== endpoint.image ||
    peer.host.CgroupnsMode !== "host" ||
    obj(peer.host.RestartPolicy).Name !== "no" ||
    obj(peer.host.LogConfig).Type !== "none"
  )
    throw new Error("Project peer configuration mismatch");
  const id = peer.id;
  const fresh = peer.status === "created";
  if (stateId) await verifyVolume(io, cid, owner, id);
  if (fresh || resume) {
    await assertActive();
    await io.request("POST", "containers/" + id + "/start");
    peer = await inspectPeer(io, plan, cid);
  }
  if (!peer?.running || peer.id !== id)
    throw new Error("Project peer not running");
  const workload = await io.request("GET", "containers/" + cid + "/json");
  if (
    workload.Id !== cid ||
    obj(workload.State).Running !== true ||
    !peer.resolver ||
    !workload.ResolvConfPath ||
    (workload.ResolvConfPath !== peer.resolver) !== peer.isolated
  )
    throw new Error("Project peer resolver mismatch");
  await assertActive();
  const verify = (mode: string) =>
    run(io, id, "sh", "-ec", guard, "guard", id, origin.hostname, port, mode);
  if (endpoint.isolated) await checkBinding(io, id, endpoint.isolated);
  await verify(fresh || resume ? "install" : "check");
  if (endpoint.deviceService) {
    await endpoint.deviceService.bind(cid, id);
    await assertActive();
  }
  if (fresh && !resume) await login(io, id, plan, cid, endpoint, assertActive);
  for (let attempt = 0; attempt < 40; attempt++) {
    await assertActive();
    const observed = await proof(
      io,
      id,
      serviceOrigin,
      !!transport,
      endpoint.exit,
      !!endpoint.deviceService,
    ).catch(() => undefined);
    if (observed && observed !== "connecting") {
      await verify("check");
      const current = await inspectPeer(io, plan, cid);
      if (!current?.running || current.id !== id)
        throw new Error("Project peer replaced");
      await assertActive();
      if (transport) {
        if (!io.observed || !endpoint.assertCurrent)
          throw Error("Missing isolated project authority");
        const authority = async () => {
          await endpoint.assertCurrent!();
          await assertActive();
        };
        await authority();
        if (resume) {
          await endpoint.confirm(observed);
          await authority();
        }
        await io.observed(id);
        const exitPolicy = endpoint.exit
          ? {
              address: endpoint.exit.address,
              privateNetwork: endpoint.exit.privateNetwork,
              projectResolver: endpoint.exit.projectResolver,
              deny: [
                ...plan.resolved.network.managementDenyRules,
                ...(io.managementDenyRules ?? []),
              ],
            }
          : undefined;
        const existing =
          !fresh &&
          (await run(io, id, "ip", "-o", "link", "show")).includes(": app0@");
        // A lost readback after wiring must not strand the original launcher.
        // A delivered workload or a recovery claim cannot take this path.
        let pending: string | undefined;
        if (
          existing &&
          !resume &&
          exitPolicy &&
          io.assertWaiting &&
          (await sealedPeer(io, id))
        ) {
          await io.assertWaiting();
          pending = await inspectWire(io, plan, cid, id, {
            state: peer.stateId,
            replacement: peer.replacementId,
          });
          if (!pending) throw Error("Missing original project helper");
        }
        if (!existing || pending)
          await wireProject(
            io,
            run,
            id,
            cid,
            observed.address,
            endpoint.image,
            authority,
            {
              ...owner,
              [isolatedLabel]: isolatedMode,
              ...(resume?.replacement && {
                [replacementLabel]: resume.replacement,
              }),
            },
            pending ?? resume?.wireId,
            !!resume?.replacement,
            exitPolicy,
            !!endpoint.deviceService,
            pending ? io.assertWaiting : undefined,
          );
        else if (exitPolicy)
          await verifyExit(io, run, id, observed.address, exitPolicy);
        await verifyProjectLink(io, id, observed.address);
        await authority();
      }
      if (!resume) await endpoint.confirm(observed);
      return;
    }
    // A replacement resumes the saved identity without a fresh login.
    // Give NetBird's own reconnect time to finish, using the same bounded
    // number of reads. Keep fast startup and check ownership on every read.
    const reconnecting =
      resume?.replacement && observed === "connecting" && attempt >= 10;
    await delay(reconnecting ? 1000 : 250, undefined, {
      signal: plan.observationClaim?.signal,
    });
  }
  throw new Error("Project peer readiness timeout");
}

// Read local rules without requiring a live management connection.
export async function sealedPeer(io: PeerIO, id: string) {
  return (
    (
      await run(
        io,
        id,
        "sh",
        "-ec",
        `rules=$(iptables -w -t raw -S PREROUTING)
if echo "$rules" | grep -Eq '^-A PREROUTING -i (app0|wt0) -j DROP$'; then echo sealed; else echo open; fi`,
      )
    ).trim() === "sealed"
  );
}

export async function resumePeer(
  io: PeerIO,
  plan: ProvisionPlan,
  endpoint: ProjectEndpoint,
  ids: {
    workloadId: string;
    peerId: string;
    wireId: string;
    replacement?: string;
  },
  stateId?: string,
) {
  const { workloadId: cid, peerId, wireId } = ids;
  const claim = plan.observationClaim;
  if (
    !claim ||
    plan.executionPhase !== "observe" ||
    !endpoint.isolated ||
    !endpoint.assertResume
  )
    throw Error("Missing project recovery authority");
  const active = async () => {
    claim.signal.throwIfAborted();
    await claim.renew();
    await endpoint.assertResume!(
      cid,
      peerId,
      plan.identity.allocationId,
      plan.identity.generation,
    );
    claim.signal.throwIfAborted();
  };
  await active();
  const get = (id: string) =>
    io.request("GET", "containers/" + dockerId(id) + "/json");
  const peer = await inspectPeer(io, plan, cid);
  const detail = await get(peerId);
  const expected = transportSpec(endpoint.isolated, new URL(endpoint.origin));
  if (
    !peer?.isolated ||
    peer.id !== peerId ||
    peer.image !== endpoint.image ||
    JSON.stringify(obj(detail.Config).Entrypoint) !==
      JSON.stringify(expected.container.Entrypoint) ||
    JSON.stringify(obj(detail.Config).Cmd) !==
      '["service","run","--log-file","console"]' ||
    !obj((await get(cid)).State).Running ||
    (await inspectWire(io, plan, cid, peerId)) !== wireId
  )
    throw Error("Project recovery target changed");
  if (peer.running && !(await sealedPeer(io, peerId)))
    throw Error("Project peer already active");
  for (const id of [wireId, peerId]) {
    if (obj((await get(id)).State).Running) {
      await active();
      await io.request("POST", "containers/" + id + "/kill", undefined, [409]);
    }
    if (
      obj((await get(id)).State).Status !==
      (ids.replacement ? "created" : "exited")
    )
      throw Error("Project restart incomplete");
  }
  await preparePeer(
    {
      ...io,
      // A delayed exec-create response cannot carry authorization forward.
      startExec: (id, stdin) => io.startExec(id, stdin, active),
      observed: async (p, h) => {
        if (p !== peerId || (h !== undefined && h !== wireId))
          throw Error("Project recovery identity mismatch");
        await active();
      },
    },
    plan,
    cid,
    endpoint,
    active,
    ids,
    stateId,
  );
}

function peerSpec(
  endpoint: ProjectEndpoint,
  cid: string,
  transport: ReturnType<typeof transportSpec> | undefined,
  owner: Record<string, string>,
) {
  return {
    Image: endpoint.image,
    Labels: {
      ...owner,
      ...(transport && { [isolatedLabel]: isolatedMode }),
    },
    Entrypoint: ["netbird"],
    ...transport?.container,
    // Opt out on the new service peer only. Never edit an account, an
    // external developer installation or a peer already in use.
    ...(transport &&
      endpoint.publishedForDevices && {
        Env: [...transport.container.Env, "NB_LAZY_CONN=off"],
      }),
    Cmd: ["service", "run", "--log-file", "console"],
    HostConfig: {
      NetworkMode: "container:" + cid,
      CapAdd: ["NET_ADMIN"],
      ...transport?.host,
      ...(endpoint.deviceService &&
        endpoint.deviceService.origin !== endpoint.origin && {
          ExtraHosts: [
            new URL(endpoint.deviceService.origin).hostname + ":127.0.0.1",
          ],
        }),
      ...(owner[stateLabel] && {
        Mounts: [
          {
            Type: "volume",
            Source: volumeName(cid),
            Target: "/var/lib/netbird",
            VolumeOptions: { NoCopy: true, Labels: owner },
          },
        ],
      }),
      CgroupnsMode: "host",
      RestartPolicy: { Name: "no" },
      LogConfig: { Type: "none" },
      Devices: [
        {
          PathOnHost: "/dev/net/tun",
          PathInContainer: "/dev/net/tun",
          CgroupPermissions: "rwm",
        },
      ],
    },
  };
}
function volumeName(cid: string) {
  return "hitchlet-state-" + dockerId(cid);
}
async function verifyVolume(
  io: PeerIO,
  cid: string,
  owner: Record<string, string>,
  peerId?: string,
  expected?: { state: unknown; replacement: unknown },
) {
  const name = volumeName(cid);
  const volume = await io.request("GET", "volumes/" + name);
  if (
    !io.inventory ||
    volume.Name !== name ||
    volume.Driver !== "local" ||
    volume.Scope !== "local" ||
    Object.keys(obj(volume.Options)).length ||
    !Object.entries(owner).every(([k, v]) => obj(volume.Labels)[k] === v)
  )
    throw Error("Project state ownership mismatch");
  for (const item of await io.inventory()) {
    const c = obj(item);
    if (
      !Array.isArray(c.Mounts) ||
      (c.Id !== peerId &&
        c.Mounts.some(
          (m) => obj(m).Name === name || obj(m).Source === volume.Mountpoint,
        ))
    )
      throw Error("Project state already in use");
  }
  if (peerId) {
    const p = await io.request(
      "GET",
      "containers/" + dockerId(peerId) + "/json",
    );
    const mounts = p.Mounts;
    if (
      p.Id !== peerId ||
      !Array.isArray(mounts) ||
      mounts.length !== 1 ||
      obj(mounts[0]).Type !== "volume" ||
      obj(mounts[0]).Name !== name ||
      obj(mounts[0]).Destination !== "/var/lib/netbird" ||
      obj(mounts[0]).RW !== true ||
      obj(obj(p.Config).Labels)[stateLabel] !== owner[stateLabel]
    )
      throw Error("Project state mount mismatch");
  }
  return volume.CreatedAt;
}

export async function replacePeer(
  io: PeerIO,
  plan: ProvisionPlan,
  endpoint: ProjectEndpoint,
  ids: { workloadId: string; peerId: string; wireId: string },
  stateId: string,
) {
  const claim = plan.observationClaim;
  const { workloadId: cid, peerId, wireId } = ids;
  if (
    !claim?.replaceProject ||
    !io.inventory ||
    plan.executionPhase !== "observe" ||
    !endpoint.isolated ||
    !endpoint.assertResume ||
    !pinnedImage.test(endpoint.image)
  )
    throw Error("Missing replacement authority");
  const active = async () => {
    claim.signal.throwIfAborted();
    await claim.renew();
    await endpoint.assertResume!(
      cid,
      peerId,
      plan.identity.allocationId,
      plan.identity.generation,
    );
    claim.signal.throwIfAborted();
  };
  await active();
  const detail = (id: string) =>
    io.request("GET", "containers/" + id + "/json", undefined, [404]);
  const app = await detail(dockerId(cid)),
    old = await detail(dockerId(wireId));
  const owner = {
    ...labels(plan, cid),
    [isolatedLabel]: isolatedMode,
    [stateLabel]: stateId,
  };
  if (
    app.Id !== cid ||
    !obj(app.State).Running ||
    obj(obj(app.Config).Labels)[stateLabel] !== stateId ||
    Object.keys(await detail(dockerId(peerId))).length ||
    (await inspectPeer(io, plan, cid)) ||
    (await inspectWire(io, plan, cid, peerId)) !== wireId ||
    obj(old.State).Status !== "exited" ||
    obj(obj(old.Config).Labels)[stateLabel] !== stateId ||
    (await io.inventory()).some(
      (v) =>
        obj(v).Id !== wireId &&
        obj(obj(v).Labels)["io.hitchlet.project-peer.workload"] === cid,
    )
  )
    throw Error("Original project objects changed");
  const original = await verifyVolume(io, cid, owner);
  const transport = transportSpec(endpoint.isolated, new URL(endpoint.origin));
  const replacementId = randomUUID();
  const expected = { ...owner, [replacementLabel]: replacementId };
  const create = async (name: string, body: unknown) => {
    // Read back the unique attempt even when the Docker reply was lost.
    const result = await io
      .request("POST", "containers/create?name=" + name, body)
      .catch(() => undefined);
    const actual = await detail(name);
    if (
      (result && result.Id !== actual.Id) ||
      actual.Name !== "/" + name ||
      obj(actual.State).Status !== "created" ||
      !Object.entries(expected).every(
        ([k, v]) => obj(obj(actual.Config).Labels)[k] === v,
      )
    )
      throw Error("Replacement not confirmed");
    return dockerId(actual.Id);
  };
  await active();
  await io.request("DELETE", "containers/" + wireId + "?v=1");
  if (
    Object.keys(await detail(wireId)).length ||
    original !== (await verifyVolume(io, cid, owner))
  )
    throw Error("Project replacement precondition changed");
  const change = { ...ids, replacementId };
  await active();
  await claim.replaceProject({ ...change, step: "begin" });
  const newPeerId = await create(name(cid), {
    ...peerSpec(endpoint, cid, transport, owner),
    Labels: expected,
  });
  await claim.replaceProject({ ...change, step: "peer", newPeerId });
  if (original !== (await verifyVolume(io, cid, owner, newPeerId)))
    throw Error("Project state replaced");
  await active();
  await claim.replaceProject({ ...change, step: "wire", newPeerId });
  const newWireId = await create(
    "hitchlet-wire-" + cid,
    wireSpec(endpoint.image, expected, cid, newPeerId),
  );
  await active();
  await claim.replaceProject({
    ...change,
    step: "commit",
    newPeerId,
    newWireId,
  });
  const current = { workloadId: cid, peerId: newPeerId, wireId: newWireId };
  await resumePeer(
    io,
    plan,
    endpoint,
    { ...current, replacement: replacementId },
    stateId,
  );
  return current;
}
