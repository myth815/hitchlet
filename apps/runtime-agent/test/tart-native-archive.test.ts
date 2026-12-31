import { afterEach, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
  lstat,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalJson,
  type TartAllocationIdentity,
  type TartInspection,
  type TartRuntimeFacts,
  type TartRuntimeCheckout,
  type VmNativeArchiveStageSelection,
} from "@hitchlet/contracts/internal";
import { createTartRuntimeOperations } from "../src/tart-server.js";
import { archiveStagePartialName } from "../src/archive-stage-transfer.js";
import { FileJournal } from "../src/journal.js";
import type { TartCheckoutDisks } from "../src/drivers/tart-checkout-disks.js";

const uuid = randomUUID;
const sha = (text: string | Buffer) =>
  "sha256:" + createHash("sha256").update(text).digest("hex");
const hash = (value: unknown) => sha(canonicalJson(value)).slice(7);
function evidenceId(value: unknown) {
  const d = hash(value);
  return [
    d.slice(0, 8),
    d.slice(8, 12),
    "8" + d.slice(13, 16),
    "8" + d.slice(17, 20),
    d.slice(20, 32),
  ].join("-");
}
const cleanup: string[] = [];
afterEach(async () => {
  for (const directory of cleanup.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const home = await realpath(
    await mkdtemp(join(tmpdir(), "tart-archive-proof-")),
  );
  cleanup.push(home);
  const backing = join(home, "engine");
  await mkdir(backing, { mode: 0o700 });
  const records = join(home, ".hitchlet-checkout-runtime");
  await mkdir(records, { mode: 0o700 });
  await mkdir(join(home, ".hitchlet-tart-captures"), { mode: 0o700 });
  const config = {
    installationId: "install",
    runtimeIdentityId: "runtime",
    nativeRuntimeNamespaceId: uuid(),
  };
  const identity: TartAllocationIdentity = {
    installationId: config.installationId,
    runtimeIdentityId: config.runtimeIdentityId,
    connectionRevisionId: "revision",
    allocationId: uuid(),
    generation: 1,
    operationId: uuid(),
    controlVersion: 2,
    purpose: "tenant",
  };
  const facts: TartRuntimeFacts = {
    nativeRuntimeNamespaceId: config.nativeRuntimeNamespaceId,
    tartVersion: "fixture",
    hostOS: "macos",
    hostArch: "arm64",
    hostCpuCount: 4,
    hostMemoryBytes: 8 * 1024 * 1024 * 1024,
    storageRoot: join(home, "vms"),
    templates: [],
  };
  const journal = new FileJournal(join(home, "journal.json"));
  await journal.initialize();
  let absent = true;
  let seen: TartCheckoutDisks | undefined;
  const driver = {
    inspect: async (value: TartAllocationIdentity): Promise<TartInspection> =>
      absent
        ? {
            presence: "absent",
            identity: value,
            inventoryCompleteness: "complete",
          }
        : { presence: "unknown", identity: value, reason: "fixture-active" },
    archiveStageBacking: async (digest: string) =>
      digest === sha(backing) ? backing : undefined,
    inspectArchiveStageTarget: async (
      value: TartAllocationIdentity,
    ): Promise<TartInspection> =>
      absent
        ? {
            presence: "absent",
            identity: value,
            inventoryCompleteness: "complete",
          }
        : { presence: "unknown", identity: value, reason: "fixture-active" },
    reconcile: async (
      request: { identity: TartAllocationIdentity },
      disks?: TartCheckoutDisks,
    ): Promise<TartInspection> => {
      seen = disks;
      return {
        presence: "absent",
        identity: request.identity,
        inventoryCompleteness: "complete",
      };
    },
  } as Parameters<typeof createTartRuntimeOperations>[1];
  const operations = createTartRuntimeOperations(
    config,
    driver,
    journal,
    async () => facts,
  );
  const action = (action: unknown) =>
    operations.action({
      requestNonce: uuid(),
      expectedNativeRuntimeNamespaceId: config.nativeRuntimeNamespaceId,
      deadline: new Date(Date.now() + 60_000).toISOString(),
      controllerEpoch: 1,
      installationId: config.installationId,
      runtimeIdentityId: config.runtimeIdentityId,
      action,
    });
  return {
    home,
    backing,
    records,
    identity,
    config,
    operations,
    action,
    seen: () => seen,
    active: () => {
      absent = false;
    },
    idle: () => {
      absent = true;
    },
  };
}
async function image(path: string, contents: Buffer | string) {
  await writeFile(path, contents, { mode: 0o400 });
  return { path, digest: sha(contents), bytes: Buffer.byteLength(contents) };
}

it("archives the exact retired Tart system bundle and each workspace disk with a read pin", async () => {
  const f = await fixture();
  const capture = join(f.home, ".hitchlet-tart-captures", "capture-example");
  await mkdir(capture, { mode: 0o700 });
  const system = {
    "config.json": await image(
      join(capture, "config.json"),
      '{"configuration":"original"}',
    ),
    "disk.img": await image(join(capture, "disk.img"), Buffer.alloc(8192, 4)),
    "nvram.bin": await image(join(capture, "nvram.bin"), Buffer.alloc(256, 7)),
  };
  const volumeId = uuid(),
    otherVolume = uuid(),
    slotId = uuid(),
    otherSlot = uuid();
  const workspace = await image(
    join(capture, "workspace-" + slotId + ".img"),
    Buffer.alloc(4096, 9),
  );
  const other = await image(
    join(capture, "workspace-" + otherSlot + ".img"),
    Buffer.alloc(12288, 5),
  );
  const plan = {
    fence: {
      operationId: f.identity.operationId,
      ticketId: uuid(),
      leaseId: uuid(),
      allocationId: f.identity.allocationId,
      generation: f.identity.generation,
      controlVersion: f.identity.controlVersion,
    },
    targets: [
      {
        slot: { kind: "system" as const },
        parentVersionId: uuid(),
        replicaId: uuid(),
      },
      {
        slot: { kind: "workspace" as const, slotId },
        parentVersionId: uuid(),
        replicaId: uuid(),
      },
      {
        slot: { kind: "workspace" as const, slotId: otherSlot },
        parentVersionId: uuid(),
        replicaId: uuid(),
      },
    ],
    retainExecution: false,
  };
  const key = hash([
    plan.fence.allocationId,
    plan.fence.generation,
    plan.fence.controlVersion,
  ]);
  const stopPointId = uuid();
  const groups = [Object.values(system), [workspace], [other]];
  const replicas = plan.targets.map((target, i) => ({
    replicaId: target.replicaId,
    locationRef:
      "tart-local:" + f.config.nativeRuntimeNamespaceId + ":" + key + ":" + i,
    chargedBytes: 0,
  }));
  const disks = plan.targets.map((target, i) => ({
    ...target,
    stopPointId,
    logicalBytes: groups[i]!.reduce((n, m) => n + m.bytes, 0),
    evidenceId: evidenceId([replicas[i]!.locationRef, stopPointId, groups[i]]),
  }));
  await writeFile(
    join(f.records, key + ".capture"),
    canonicalJson({
      action: { kind: "checkout.capture", identity: f.identity, plan },
      response: {
        kind: "checkout.captured",
        identity: f.identity,
        capturedIdentity: f.identity,
        proof: { fence: plan.fence, stopPointId, disks },
        replicas,
      },
      files: {
        stopPointId,
        system,
        workspaces: [
          { slotId, volumeId, image: workspace },
          { slotId: otherSlot, volumeId: otherVolume, image: other },
        ],
      },
    }),
    { mode: 0o400 },
  );
  const open = (i: number, readId = uuid()) => ({
    kind: "open",
    selection: {
      readId,
      identity: f.identity,
      saveFence: plan.fence,
      replicaId: replicas[i]!.replicaId,
      locationRef: replicas[i]!.locationRef,
      stopPointId,
      evidenceId: disks[i]!.evidenceId,
      slot: disks[i]!.slot,
    },
    parentVersionIds: [disks[i]!.parentVersionId],
  });
  const first = open(0);
  const sys = await f.operations.archive(first);
  expect(sys.status).toBe(200);
  expect(sys.body).toMatchObject({
    format: "raw-disk",
    root: capture,
    members: Object.entries(system).map(([name, m]) => ({
      name,
      relativePath: name,
      fileSizeBytes: m.bytes,
      sizeBytes: m.bytes,
      offset: 0,
      digest: m.digest,
    })),
  });
  expect((await f.operations.archive(first)).body).toEqual(sys.body);
  expect((await f.operations.archive(open(0))).status).toBe(409);
  expect((await f.operations.action({})).status).toBe(400);
  const release = {
    kind: "checkout.release",
    identity: f.identity,
    operationId: uuid(),
    saveFence: plan.fence,
    replica: {
      replicaId: replicas[0]!.replicaId,
      locationRef: replicas[0]!.locationRef,
    },
  };
  expect((await f.action(release)).status).toBe(409);
  const work = await f.operations.archive(open(1));
  expect(work).toMatchObject({
    status: 200,
    body: {
      members: [
        {
          name: "workspace-" + volumeId + ".img",
          relativePath: "workspace-" + slotId + ".img",
          sizeBytes: 4096,
          digest: workspace.digest,
        },
      ],
    },
  });
  const second = await f.operations.archive(open(2));
  expect(second).toMatchObject({
    status: 200,
    body: {
      members: [
        { name: "workspace-" + otherVolume + ".img", sizeBytes: 12288 },
      ],
    },
  });
  await f.operations.closeArchive();
  expect(
    (await f.operations.archive({ ...first, parentVersionIds: [uuid()] }))
      .status,
  ).toBe(409);
  f.active();
  expect((await f.operations.archive(first)).status).toBe(409);
  f.idle();
  expect((await f.operations.archive(first)).status).toBe(200);
  expect(
    (
      await f.operations.archive({
        kind: "close",
        readId: first.selection.readId,
      })
    ).status,
  ).toBe(200);
  expect((await f.action(release)).status).toBe(200);
  expect((await f.operations.archive(first)).status).toBe(409);
  expect(await readFile(workspace.path)).toEqual(Buffer.alloc(4096, 9));
});

it("accepts exact Registry stage files, preserves system/workspace geometry and rejects bad stage data before native clone", async () => {
  const f = await fixture();
  const common = () => ({
    identity: f.identity,
    ownerId: uuid(),
    versionId: uuid(),
    replicaId: uuid(),
    sourceReplicaId: uuid(),
    root: { source: "delta" as const, digest: sha("root"), sizeBytes: 100 },
    parentVersionIds: [uuid()],
    backingPathDigest: sha(f.backing),
    format: "raw-disk" as const,
  });
  const systemFiles = {
    "config.json": Buffer.from('{"cfg":1}'),
    "disk.img": Buffer.alloc(4096, 2),
    "nvram.bin": Buffer.alloc(512, 3),
  };
  const volumeId = uuid(),
    slotId = uuid(),
    workspaceName = "workspace-" + volumeId + ".img";
  const workspaceFiles = { [workspaceName]: Buffer.alloc(12288, 8) };
  const makeMembers = (files: Record<string, Buffer>) =>
    Object.entries(files).map(([name, bytes]) => ({
      name,
      digest: sha(bytes),
      sizeBytes: bytes.length,
    }));
  const sys: VmNativeArchiveStageSelection = {
    ...common(),
    slot: { kind: "system" },
    members: makeMembers(systemFiles),
  };
  const wk: VmNativeArchiveStageSelection = {
    ...common(),
    slot: { kind: "workspace", slotId },
    members: makeMembers(workspaceFiles),
  };
  async function receive(
    selection: VmNativeArchiveStageSelection,
    files: Record<string, Buffer>,
  ) {
    const prepared = await f.operations.archive({
      kind: "prepare-stage",
      selection,
    });
    expect(prepared.status).toBe(200);
    const { root } = prepared.body as { root: string };
    expect(root).toBe(
      join(f.backing, ".hitchlet-archive-stage", selection.replicaId),
    );
    for (const [name, contents] of Object.entries(files))
      await image(join(root, name), contents);
    return root;
  }
  const sysRoot = await receive(sys, systemFiles),
    workRoot = await receive(wk, workspaceFiles);
  expect(
    (
      await f.operations.archive({
        kind: "prepare-stage",
        selection: { ...sys, versionId: uuid() },
      })
    ).status,
  ).toBe(409);
  const sr = await f.operations.archive({
    kind: "accept-stage",
    selection: sys,
  });
  expect(sr.status).toBe(200);
  const wr = await f.operations.archive({
    kind: "accept-stage",
    selection: wk,
  });
  expect(wr.status).toBe(200);
  expect(
    (await f.operations.archive({ kind: "accept-stage", selection: sys })).body,
  ).toEqual(sr.body);
  const ref = (receipt: unknown) => {
    const { replicaId, locationRef } = receipt as {
      replicaId: string;
      locationRef: string;
    };
    return { kind: "replica" as const, replicaId, locationRef };
  };
  const checkout: TartRuntimeCheckout = {
    systemVersionId: sys.versionId,
    system: ref(sr.body),
    workspaces: [{ slotId, versionId: wk.versionId, source: ref(wr.body) }],
  };
  const request = {
    identity: f.identity,
    template: {
      source: "local",
      name: "fixture",
      guestOS: "darwin",
      guestArch: "arm64",
      configSha256: "a".repeat(64),
    },
    resources: { cpus: 2, memoryMiB: 1024 },
    engineStorage: {
      kind: "local",
      path: f.backing,
      backingId: "b".repeat(64),
      revisionId: uuid(),
      requiredMiB: 0,
    },
    network: {
      grantId: "g",
      revisionId: "r",
      frozenPlatformDenyRevisionId: "d",
      platformDenyRevisionId: "d",
      mode: "trusted_nat",
      enforcement: "tart_nat",
      ipv6: "not_enforced",
      allowedEgress: [],
      allowedIngressSourceCidrs: [],
      accessSourceCidrs: ["0.0.0.0/0"],
      accessPorts: [22],
      managementDenyRules: [],
      contractHash: sha("network"),
    },
  };
  expect(
    (
      await f.action({
        kind: "reconcile",
        request,
        checkout: { ...checkout, systemVersionId: uuid() },
      })
    ).status,
  ).toBe(409);
  expect(
    (await f.action({ kind: "reconcile", request, checkout })).status,
  ).toBe(200);
  expect(f.seen()?.system?.["disk.img"]).toMatchObject({
    path: join(sysRoot, "disk.img"),
    bytes: 4096,
  });
  expect(f.seen()?.workspaces[0]).toMatchObject({
    slotId,
    volumeId,
    image: { path: join(workRoot, workspaceName), bytes: 12288 },
  });
  const other: VmNativeArchiveStageSelection = {
    ...common(),
    slot: { kind: "workspace", slotId: uuid() },
    members: makeMembers(workspaceFiles),
  };
  const badRoot = await receive(other, {
    [workspaceName]: Buffer.alloc(12288, 4),
  });
  const prep = await f.operations.archive({
    kind: "prepare-stage",
    selection: other,
  });
  expect(prep.status).toBe(200);
  const { transferId } = prep.body as { transferId: string };
  const pending = join(
    badRoot,
    archiveStagePartialName(transferId, workspaceName),
  );
  const foreignPart = join(
    badRoot,
    archiveStagePartialName(uuid(), workspaceName),
  );
  await writeFile(pending, "partial", { flag: "wx", mode: 0o600 });
  expect(
    await f.operations.archive({ kind: "prepare-stage", selection: other }),
  ).toEqual(prep);
  await writeFile(foreignPart, "foreign", { flag: "wx" });
  expect(
    (await f.operations.archive({ kind: "release-stage", selection: other }))
      .status,
  ).toBe(409);
  expect(await readFile(foreignPart, "utf8")).toBe("foreign");
  await unlink(foreignPart);
  expect(
    (await f.operations.archive({ kind: "accept-stage", selection: other }))
      .status,
  ).toBe(409);
  expect(
    (await f.operations.archive({ kind: "release-stage", selection: other }))
      .status,
  ).toBe(200);
  await expect(lstat(badRoot)).rejects.toMatchObject({ code: "ENOENT" });
  const foreign: VmNativeArchiveStageSelection = {
    ...common(),
    slot: { kind: "workspace", slotId: uuid() },
    members: makeMembers(workspaceFiles),
  };
  const foreignRoot = await receive(foreign, workspaceFiles);
  await rename(foreignRoot, foreignRoot + "-original");
  await mkdir(foreignRoot, { mode: 0o700 });
  await image(join(foreignRoot, workspaceName), workspaceFiles[workspaceName]!);
  expect(
    (await f.operations.archive({ kind: "accept-stage", selection: foreign }))
      .status,
  ).toBe(409);
  expect(
    (await f.operations.archive({ kind: "release-stage", selection: foreign }))
      .status,
  ).toBe(409);
  expect(await readFile(join(foreignRoot, workspaceName))).toEqual(
    workspaceFiles[workspaceName],
  );
  f.active();
  expect(
    (await f.operations.archive({ kind: "release-stage", selection: sys }))
      .status,
  ).toBe(409);
  f.idle();
  expect(
    (await f.operations.archive({ kind: "release-stage", selection: sys }))
      .status,
  ).toBe(200);
  expect(
    (await f.operations.archive({ kind: "release-stage", selection: sys }))
      .status,
  ).toBe(200);
  expect(
    (await f.action({ kind: "reconcile", request, checkout })).status,
  ).toBe(409);
  expect(await readFile(join(workRoot, workspaceName))).toEqual(
    workspaceFiles[workspaceName],
  );
  expect(
    (await f.operations.archive({ kind: "release-stage", selection: wk }))
      .status,
  ).toBe(200);
});

it("seals exact missing native stage on cleanup before any prepare reached the agent", async () => {
  const f = await fixture();
  const selection: VmNativeArchiveStageSelection = {
    identity: f.identity,
    ownerId: uuid(),
    versionId: uuid(),
    replicaId: uuid(),
    sourceReplicaId: uuid(),
    root: { source: "delta", digest: sha("root"), sizeBytes: 100 },
    parentVersionIds: [uuid()],
    backingPathDigest: sha(f.backing),
    format: "raw-disk",
    slot: { kind: "workspace", slotId: uuid() },
    members: [
      {
        name: "workspace-" + uuid() + ".img",
        digest: sha("bytes"),
        sizeBytes: 5,
      },
    ],
  };
  const release = (value: VmNativeArchiveStageSelection = selection) =>
    f.operations.archive({ kind: "release-stage", selection: value });
  const key = join(f.records, "archive-" + selection.replicaId);
  const namespace = join(f.backing, ".hitchlet-archive-stage");
  f.active();
  expect((await release()).status).toBe(409);
  await expect(lstat(key + ".intent")).rejects.toMatchObject({
    code: "ENOENT",
  });
  f.idle();
  const receipt = await release();
  expect(receipt.status).toBe(200);
  expect(receipt.body).toMatchObject({
    replicaId: selection.replicaId,
    presence: "absent",
  });
  expect((await release()).body).toEqual(receipt.body);
  expect(JSON.parse(await readFile(key + ".intent", "utf8"))).toEqual(
    selection,
  );
  expect(JSON.parse(await readFile(key + ".release", "utf8"))).toEqual(
    selection,
  );
  await expect(lstat(namespace)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await release({ ...selection, versionId: uuid() })).status).toBe(409);
  expect(
    (await f.operations.archive({ kind: "prepare-stage", selection })).status,
  ).toBe(409);
  const foreign = { ...selection, replicaId: uuid() };
  const foreignRoot = join(namespace, foreign.replicaId);
  await mkdir(namespace, { mode: 0o700 });
  await mkdir(foreignRoot, { mode: 0o700 });
  await writeFile(join(foreignRoot, "foreign"), "do not delete");
  expect((await release(foreign)).status).toBe(409);
  expect(await readFile(join(foreignRoot, "foreign"), "utf8")).toBe(
    "do not delete",
  );
  const partial = { ...selection, replicaId: uuid() };
  await writeFile(
    join(f.records, "archive-" + partial.replicaId + ".ready"),
    "{}",
    { mode: 0o400 },
  );
  expect((await release(partial)).status).toBe(409);
});
