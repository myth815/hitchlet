import type { RuntimeNetworkPlan } from "@hitchlet/contracts/internal";

const mode = "io.hitchlet.project.mode";
const state = "io.hitchlet.project.state";
const replacement = "io.hitchlet.project.replacement";
const prefix = "io.hitchlet.project-peer.";
const fullId = /^[0-9a-f]{64}$/;
type Docker = (args: readonly string[]) => Promise<string>;
type Row = {
  id: string;
  name: string;
  workload: string;
  allocation: string;
  generation: string;
};

export function assertProjectMode(
  plan: RuntimeNetworkPlan,
  labels: Record<string, unknown>,
) {
  if (
    labels[mode] !== (plan.isolatedProject ? "isolated-v1" : undefined) ||
    labels[state] !== plan.isolatedStateId
  )
    throw Error("Docker project mode differs from the network plan");
}

// Fixed projection includes stopped and renamed containers. Do not fetch Env,
// command lines or secrets. Match aliases independently of ownership labels.
async function inventory(
  docker: Docker,
  plan: RuntimeNetworkPlan,
  cid?: string,
  removed: string[] = [],
) {
  const raw = await docker([
    "container",
    "ls",
    "--all",
    "--no-trunc",
    "--format",
    '{"id":{{json .ID}},"name":{{json .Names}},"workload":{{json (.Label "io.hitchlet.project-peer.workload")}},"allocation":{{json (.Label "io.hitchlet.project-peer.allocation")}},"generation":{{json (.Label "io.hitchlet.project-peer.generation")}}}',
  ]);
  const rows: Row[] = raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  for (const r of rows)
    if (
      !fullId.test(r.id) ||
      !r.name ||
      typeof r.workload !== "string" ||
      typeof r.allocation !== "string" ||
      typeof r.generation !== "string"
    )
      throw Error("Incomplete Docker project inventory");
  return rows.filter(
    (r) =>
      removed.includes(r.id) ||
      (r.allocation === plan.allocationId &&
        r.generation === String(plan.generation)) ||
      (cid &&
        (r.workload === cid ||
          r.name === "hitchlet-peer-" + cid ||
          r.name === "hitchlet-wire-" + cid)),
  );
}

function matchesOwner(
  labels: Record<string, unknown>,
  plan: RuntimeNetworkPlan,
  cid: string,
) {
  const expected = {
    workload: cid,
    installation: plan.installationId,
    runtime: plan.runtimeIdentityId,
    allocation: plan.allocationId,
    generation: String(plan.generation),
  };
  return Object.entries(expected).every(
    ([key, value]) => labels[prefix + key] === value,
  );
}

function stateMount(mounts: unknown, cid: string) {
  if (!Array.isArray(mounts) || mounts.length !== 1) return false;
  const m = mounts[0];
  return (
    m?.Type === "volume" &&
    m.Name === "hitchlet-state-" + cid &&
    m.Destination === "/var/lib/netbird" &&
    m.RW === true
  );
}

// A named volume survives docker rm -v. A failed inspect (including a
// timeout) is not absence. Never delete by a label or a partial ID.
async function statePresent(
  docker: Docker,
  plan: RuntimeNetworkPlan,
  cid?: string,
) {
  if (!plan.isolatedStateId) return false;
  const names = (
    await docker([
      "volume",
      "ls",
      "--format",
      "{{json .Name}}",
      ...(!cid
        ? ["--filter", "label=" + state + "=" + plan.isolatedStateId]
        : []),
    ])
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (names.some((name) => typeof name !== "string" || !name))
    throw Error("Incomplete project volume inventory");
  return cid ? names.includes("hitchlet-state-" + cid) : names.length !== 0;
}

async function removeState(
  docker: Docker,
  plan: RuntimeNetworkPlan,
  cid: string,
) {
  if (!(await statePresent(docker, plan, cid))) return;
  const name = "hitchlet-state-" + cid;
  const volume = JSON.parse(
    await docker(["volume", "inspect", "--format", "{{json .}}", name]),
  );
  const labels = volume.Labels ?? {};
  assertProjectMode(plan, labels);
  if (
    volume.Name !== name ||
    volume.Driver !== "local" ||
    volume.Scope !== "local" ||
    !(
      volume.Options === null ||
      (typeof volume.Options === "object" &&
        !Array.isArray(volume.Options) &&
        Object.keys(volume.Options).length === 0)
    ) ||
    labels["io.hitchlet.allocation"] !== undefined ||
    labels[replacement] !== undefined ||
    !matchesOwner(labels, plan, cid)
  )
    throw Error("Project state volume ownership mismatch");
  // No --force. Docker refuses deletion even for stopped foreign consumers.
  await docker(["volume", "rm", name]);
}

export async function assertProjectAbsent(
  docker: Docker,
  plan: RuntimeNetworkPlan,
  cid?: string,
  removed: string[] = [],
) {
  if ((await inventory(docker, plan, cid, removed)).length)
    throw Error("Project endpoint remains on Engine");
  if (await statePresent(docker, plan, cid))
    throw Error("Project state volume remains on Engine");
}

export async function revokeProject(
  docker: Docker,
  plan: RuntimeNetworkPlan,
  cid: string,
  savedPeer?: string,
  rememberPeer?: (id: string) => Promise<void>,
) {
  if (
    !fullId.test(cid) ||
    (plan.isolatedWorkloadId !== undefined
      ? plan.isolatedWorkloadId !== cid
      : plan.containerIds.length > 1 ||
        (plan.containerIds.length === 1 && plan.containerIds[0] !== cid)) ||
    (savedPeer !== undefined &&
      (!fullId.test(savedPeer) || savedPeer === cid)) ||
    !plan.isolatedProject
  )
    throw Error("Missing isolated workload identity");
  const rows = await inventory(docker, plan, cid, savedPeer ? [savedPeer] : []);
  const peer = rows.find((r) => r.name === "hitchlet-peer-" + cid);
  const helper = rows.find((r) => r.name === "hitchlet-wire-" + cid);
  if (
    rows.length !== Number(!!peer) + Number(!!helper) ||
    (helper && !peer && !savedPeer) ||
    (peer && savedPeer && peer.id !== savedPeer) ||
    (helper && helper.id === savedPeer)
  )
    throw Error("Unexpected project endpoint inventory");
  const removed: string[] = [];
  for (const row of [helper, peer]) {
    if (!row) continue;
    const info = JSON.parse(
      await docker([
        "container",
        "inspect",
        "--format",
        '{"id":{{json .Id}},"name":{{json .Name}},"labels":{{json .Config.Labels}},"host":{{json .HostConfig}},"image":{{json .Config.Image}},"entry":{{json .Config.Entrypoint}},"cmd":{{json .Config.Cmd}},"mounts":{{json .Mounts}}}',
        row.id,
      ]),
    );
    const labels = info.labels,
      host = info.host;
    assertProjectMode(plan, labels);
    if (
      info.id !== row.id ||
      info.name !== "/" + row.name ||
      labels["io.hitchlet.allocation"] !== undefined ||
      !matchesOwner(labels, plan, cid) ||
      labels[replacement] !== plan.isolatedReplacementId ||
      host.Privileged !== false ||
      host.RestartPolicy?.Name !== "no" ||
      (row === helper
        ? host.NetworkMode !== "container:" + cid ||
          host.PidMode !== "container:" + (peer?.id ?? savedPeer) ||
          !/^(?:docker\.io\/)?netbirdio\/netbird@sha256:[a-f0-9]{64}$/.test(
            info.image,
          ) ||
          JSON.stringify(info.entry) !== '["sleep","30"]' ||
          (info.cmd !== null && JSON.stringify(info.cmd) !== "[]") ||
          !Array.isArray(info.mounts) ||
          info.mounts.length !== 0 ||
          !Array.isArray(host.SecurityOpt) ||
          !host.SecurityOpt.includes("no-new-privileges") ||
          host.CapDrop?.length !== 1 ||
          host.CapDrop[0] !== "ALL" ||
          host.CapAdd?.length !== 1 ||
          !["NET_ADMIN", "CAP_NET_ADMIN"].includes(host.CapAdd[0])
        : host.NetworkMode !== "bridge" ||
          host.PidMode !== "" ||
          (plan.isolatedStateId && !stateMount(info.mounts, cid)))
    )
      throw Error("Project endpoint ownership or isolation mismatch");
    removed.push(row.id);
  }
  // Validate both identities before the first destructive call. A failed or
  // timed-out DELETE leaves the durable tombstone pending for a fresh read.
  if (peer && rememberPeer) await rememberPeer(peer.id);
  for (const id of removed)
    await docker(["container", "rm", "--force", "--volumes", id]);
  await removeState(docker, plan, cid);
  await assertProjectAbsent(
    docker,
    plan,
    cid,
    savedPeer ? [...removed, savedPeer] : removed,
  );
}
