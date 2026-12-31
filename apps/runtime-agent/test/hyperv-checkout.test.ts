import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CapturePlan,
  VmRetainedContentSelection,
} from "@hitchlet/contracts/internal";
import { afterEach, expect, it, vi } from "vitest";
import {
  HyperVLocalDriver,
  type HyperVNativeCommand,
  type HyperVNativeVm,
  type HyperVRequest,
} from "../src/drivers/hyperv.js";
import type {
  HyperVCheckout,
  HyperVStagedCheckout,
} from "../src/drivers/hyperv-checkout.js";
import { hyperVPublicKeyFingerprint } from "../src/drivers/hyperv-guest.js";
import type { HyperVGuestBootstrapPort } from "../src/drivers/hyperv-guest.js";
import { windowsPowerShell } from "../src/windows-powershell.js";

const guid = (value: number) =>
  `10000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const digest = (letter: string) => "sha256:" + letter.repeat(64);
const identity: HyperVRequest["identity"] = {
  installationId: "installation",
  runtimeIdentityId: "runtime",
  connectionRevisionId: "connection",
  allocationId: guid(200),
  generation: 1,
  operationId: "create",
  controlVersion: 1,
  purpose: "tenant",
};
const returnIdentity = {
  ...identity,
  operationId: "return",
  controlVersion: 2,
};
const staging = {
  kind: "local" as const,
  path: "D:\\storage",
  backingId: "a".repeat(64),
};
const system = {
  path: "D:\\templates\\system.vhdx",
  digest: digest("b"),
  dataWriteGuid: guid(1),
};
const mother = {
  path: "D:\\templates\\workspace.vhdx",
  digest: digest("c"),
  dataWriteGuid: guid(2),
};
const checkout: HyperVCheckout = {
  system: { slotId: guid(4), source: "template", layers: [system] },
  workspaces: [
    {
      slotId: guid(5),
      name: "source",
      source: "template",
      layers: [mother],
      diskId: guid(6),
      partitionId: guid(7),
    },
    {
      slotId: guid(8),
      name: "build output",
      source: "template",
      layers: [mother],
      diskId: guid(9),
      partitionId: guid(10),
    },
  ],
};
const slotIds = [
  checkout.system.slotId,
  ...checkout.workspaces.map((slot) => slot.slotId),
];
const keys = (seed: number) => {
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, seed),
  ]);
  const publicKey = "ssh-ed25519 " + blob.toString("base64");
  return { publicKey, fingerprint: hyperVPublicKeyFingerprint(publicKey) };
};
const seed = (number: number) => ({
  nonce: "0123456789abcdef",
  account: "workspace",
  clientPublicKey: keys(number).publicKey,
  clientPublicKeyFingerprint: keys(number).fingerprint,
});
const request: HyperVRequest = {
  identity,
  template: {
    configPath: "D:\\templates\\system.vmcx",
    configSha256: "b".repeat(64),
    guestOs: "linux",
    architecture: "amd64",
    generation: 2,
  },
  linuxBootstrap: seed(1),
  resources: { cpus: 2, memoryMiB: 2048 },
  switchName: "test switch",
};
const operationId = guid(11);
const vmId = guid(12);
const stopPointId = guid(13);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture(guestBootstrap?: HyperVGuestBootstrapPort) {
  const manifestDirectory = await mkdtemp(
    join(tmpdir(), "hitchlet-hyperv-checkout-"),
  );
  roots.push(manifestDirectory);
  const inspections: unknown[] = [];
  const vms = new Map<string, HyperVNativeVm>();
  const calls: HyperVNativeCommand[] = [];
  const f = {
    failStage: false,
    lostStart: false,
    rejectResume: false,
    loseConnectReply: false,
  };
  const run = async (command: HyperVNativeCommand) => {
    calls.push(command);
    const { action, directory, checkout: volumes } = command;
    if (action === "inspect" && inspections.length) return inspections.shift();
    let vm = vms.get(directory);
    if (action === "prepare") return { prepared: true };
    if (action === "import") {
      vm = {
        id: vms.size === 0 ? vmId : guid(20),
        owner: command.owner,
        directory,
        configurationPath: win32.join(directory, "vm", "config"),
        diskPaths: [],
        cpus: 2,
        memoryMiB: 2048,
        templateParentsVerified: false,
        dynamicMemory: false,
        generation: 2,
        state: "stopped",
        switchNames: [request.switchName],
        dynamicMac: true,
        ipv4: ["192.0.2.100"],
        linuxHostPublicKey: keys(2).publicKey,
      };
      vms.set(directory, vm);
    }
    if (vm && action === "configure" && volumes) {
      vm.templateParentsVerified = true;
      vm.diskPaths = [volumes.system, ...volumes.workspaces].map(({ slotId }) =>
        win32.join(directory, "checkout-disks", slotId + ".vhdx"),
      );
      if (
        command.spec?.template.guestOs === "windows" &&
        volumes.system.source === "version"
      )
        vm.switchNames = [""];
    }
    if (vm && action === "start") vm.state = "running";
    if (vm && action === "connect-checkout") {
      expect(command.checkoutNetworkAuthorized).toBe(true);
      vm.switchNames = [request.switchName];
      if (f.loseConnectReply) {
        f.loseConnectReply = false;
        throw Error("connect reply lost");
      }
    }
    if (action === "mount-checkout") return { status: "mounted" };
    if (vm && action === "retain-checkout" && volumes && command.retention) {
      vm.state = command.retention.retainExecution ? "other" : "stopped";
      if (f.failStage) throw Error("staging interrupted");
      return {
        operationId,
        stopPointId,
        vmId: vm.id,
        disks: [volumes.system, ...volumes.workspaces]
          .filter(({ slotId }) => command.retention!.slotIds.includes(slotId))
          .map((slot, index) => ({
            slotId: slot.slotId,
            path: win32.join(
              staging.path,
              ".hitchlet-checkout-handoffs",
              operationId,
              slot.slotId + ".vhdx",
            ),
            digest: digest(["d", "e", "f"][index]!),
            sizeBytes: (index + 1) * 1024,
            logicalBytes: 1_048_576,
            dataWriteGuid: guid(30 + index),
            parentDigest: slot.layers.at(-1)!.digest,
            parentDataWriteGuid: slot.layers.at(-1)!.dataWriteGuid,
            parentLayers: slot.layers,
            ...("diskId" in slot
              ? {
                  workspace: {
                    diskId: slot.diskId,
                    partitionId: slot.partitionId,
                  },
                }
              : {}),
          })),
        execution: command.retention.retainExecution
          ? {
              state: "saved",
              compatibility: digest("a"),
              dependencies: ["vmcx", "vmrs", "vmgs"].map((extension) => ({
                path: win32.join(directory, "vm", `${vm!.id}.${extension}`),
                digest: digest("a"),
                sizeBytes: 96,
              })),
            }
          : { state: "off" },
      };
    }
    if (vm && action === "resume-checkout") {
      if (command.checkoutResume?.phase === "verify") {
        if (f.rejectResume) throw Error("native dependencies changed");
        return { compatible: true };
      }
      vm.state = "running";
      if (command.checkoutResume?.phase === "start" && f.lostStart) {
        f.lostStart = false;
        throw Error("native resume reply lost");
      }
    }
    if (vm && command.checkoutHostPublicKey)
      vm.linuxHostPublicKey = command.checkoutHostPublicKey;
    if (action === "remove") {
      expect(command.checkoutStorageAccepted).toBe(true);
      vms.delete(directory);
      vm = undefined;
    }
    return vm
      ? {
          presence: "present",
          inventoryComplete: true,
          directoryPresent: true,
          vm: structuredClone(vm),
        }
      : {
          presence: "absent",
          inventoryComplete: true,
          directoryPresent: false,
        };
  };
  const create = () =>
    new HyperVLocalDriver({
      manifestDirectory,
      workRoot: "D:\\allocations",
      run,
      storageAt: async () => staging,
      standbyLock: (_path, work) => work(),
      ...(guestBootstrap && { guestBootstrap }),
    });
  return { driver: create(), create, calls, f, inspections };
}

function acceptance(staged: HyperVStagedCheckout) {
  return {
    operationId: staged.operationId,
    stopPointId: staged.stopPointId,
    disks: staged.disks.map(({ slotId, digest, sizeBytes }) => ({
      slotId,
      digest,
      sizeBytes,
    })),
  };
}

function fence(
  owner: HyperVRequest["identity"],
  operation: string,
  lease: string,
) {
  return {
    operationId: operation,
    ticketId: guid(101),
    leaseId: lease,
    allocationId: owner.allocationId,
    generation: owner.generation,
    controlVersion: owner.controlVersion,
  };
}

const checkoutId = guid(103);
const checkpointRegistration = {
  checkpointId: guid(102),
  registrationId: guid(104),
  capabilityId: guid(105),
  identityAuthorityId: guid(106),
  scope: { kind: "same_host" as const, hostId: guid(107) },
};

function published(staged: HyperVStagedCheckout): HyperVCheckout {
  const saved = (original: HyperVCheckout["system"]) => {
    const { path, digest, dataWriteGuid } = staged.disks.find(
      (disk) => disk.slotId === original.slotId,
    )!;
    return {
      ...original,
      source: "version" as const,
      layers: [...original.layers, { path, digest, dataWriteGuid }],
    };
  };
  return {
    system: saved(checkout.system),
    workspaces: checkout.workspaces.map((slot) => ({
      ...slot,
      ...saved(slot),
    })),
  };
}

it("keeps the source after a partial return and retires only after exact Storage acceptance", async () => {
  const { driver, f, calls, create } = await fixture();
  const native = await driver.reconcileCheckout(request, checkout);
  expect(native.vm?.diskPaths).toHaveLength(3);
  expect(
    calls
      .find(({ action }) => action === "configure")
      ?.checkout?.workspaces.map((slot) => slot.layers[0]?.path),
  ).toEqual([mother.path, mother.path]);
  expect(() =>
    driver.reconcileCheckout(request, {
      ...checkout,
      workspaces: [checkout.workspaces[0], checkout.workspaces[0]],
    }),
  ).toThrow();
  const selection = {
    operationId,
    staging,
    slotIds: [...slotIds].reverse(),
    retainExecution: false,
  };
  f.failStage = true;
  await expect(driver.stageCheckout(returnIdentity, selection)).rejects.toThrow(
    "interrupted",
  );
  expect(await driver.destroy(returnIdentity)).toMatchObject({
    presence: "unknown",
    reason: "checkout_return_fenced",
  });
  await expect(
    driver.retireCheckout(returnIdentity, operationId),
  ).rejects.toThrow("Storage accepts every disk");
  expect(calls.some(({ action }) => action === "remove")).toBe(false);
  f.failStage = false;
  const recovered = create();
  const staged = await recovered.stageCheckout(returnIdentity, selection);
  expect(staged.stopPointId).toBe(stopPointId);
  const accepted = acceptance(staged);
  await expect(
    recovered.acceptCheckoutStorage(returnIdentity, {
      ...accepted,
      disks: accepted.disks.slice(1),
    }),
  ).rejects.toThrow("does not cover");
  await recovered.acceptCheckoutStorage(returnIdentity, accepted);
  expect(
    await recovered.retireCheckout(returnIdentity, operationId),
  ).toMatchObject({ presence: "absent" });
  expect(
    await recovered.retireCheckout(returnIdentity, operationId),
  ).toMatchObject({ presence: "absent" });
});

it("rotates a retained Windows lease before connecting its switch and replays a lost activation reply", async () => {
  const guestReceipt = async (
    bootstrap: Parameters<HyperVGuestBootstrapPort["apply"]>[0],
  ) => {
    const { clientPublicKey: _, ...publicRequest } = bootstrap;
    return {
      ...publicRequest,
      status: "applied",
      hostPublicKey: keys(3).publicKey,
      hostKeyFingerprint: keys(3).fingerprint,
      observedAt: new Date(0).toISOString(),
    };
  };
  const rekey = vi
    .fn(guestReceipt)
    .mockRejectedValueOnce(Error("rekey unavailable"));
  const { driver, create, calls, f } = await fixture({
    inspect: guestReceipt,
    apply: guestReceipt,
    rekey,
  });
  const { linuxBootstrap: _, ...fresh } = request;
  const windows = {
    ...fresh,
    template: {
      ...fresh.template,
      guestOs: "windows" as const,
      parentDisks: [system.path],
    },
  };
  const retained = {
    ...checkout,
    system: {
      ...checkout.system,
      source: "version" as const,
      layers: [system, { ...mother }],
    },
  };
  const prepare = vi.fn(async () => {});
  const booted = await driver.reconcileCheckout(
    windows,
    retained,
    undefined,
    prepare,
  );
  expect(booted.vm).toMatchObject({
    id: vmId,
    switchNames: [""],
    state: "running",
  });
  expect(prepare).toHaveBeenCalledOnce();
  const bootstrap = {
    identity: windows.identity,
    vmId,
    guestOs: "windows" as const,
    architecture: "amd64" as const,
    ...seed(4),
  };
  await expect(driver.bootstrapApply(bootstrap)).resolves.toMatchObject({
    presence: "unknown",
    reason: "windows_checkout_rekey_unconfirmed",
  });
  expect(calls.some(({ action }) => action === "connect-checkout")).toBe(false);
  f.loseConnectReply = true;
  await expect(driver.bootstrapApply(bootstrap)).resolves.toMatchObject({
    presence: "unknown",
    reason: "windows_checkout_activation_unconfirmed",
  });
  await expect(create().bootstrapApply(bootstrap)).resolves.toMatchObject({
    presence: "present",
    bootstrapStatus: "applied",
    vm: { switchNames: [request.switchName] },
  });
  expect(rekey).toHaveBeenCalledTimes(2);
  expect(
    calls.filter(({ action }) => action === "connect-checkout"),
  ).toHaveLength(2);
});

it("rechecks only the retired VM on ordinary destroy after scoped checkout acceptance", async () => {
  const { driver, create, calls, inspections } = await fixture();
  const { vm } = await driver.reconcileCheckout(request, checkout);
  const captureFence = fence(returnIdentity, operationId, guid(202));
  const staged = await driver.stageCheckout(returnIdentity, {
    operationId,
    staging,
    slotIds,
    retainExecution: false,
    captureFence,
    captureReplicas: slotIds.map((slotId, n) => ({
      slotId,
      replicaId: guid(300 + n),
    })),
  });
  const scope = {
    fence: captureFence,
    vmId,
    verifyReplicas: vi.fn(async () => {}),
  };
  await driver.acceptCheckoutStorage(returnIdentity, acceptance(staged), scope);
  expect(await driver.destroy(returnIdentity)).toMatchObject({
    presence: "unknown",
    reason: "checkout_return_fenced",
  });
  expect(calls.some(({ action }) => action === "remove")).toBe(false);
  expect(
    await driver.retireCheckout(returnIdentity, operationId, vmId),
  ).toMatchObject({
    presence: "absent",
    inventoryComplete: true,
  });

  const recovered = create();
  const start = calls.length;
  for (const changed of [
    { ...returnIdentity, operationId: "different" },
    { ...returnIdentity, controlVersion: 1 },
    { ...returnIdentity, controlVersion: 3 },
  ]) {
    expect(await recovered.destroy(changed)).toMatchObject({
      presence: "unknown",
    });
  }
  expect(await recovered.destroy(returnIdentity, guid(303))).toMatchObject({
    presence: "unknown",
  });
  expect(await recovered.stop(returnIdentity)).toMatchObject({
    presence: "unknown",
  });
  await expect(
    recovered.acceptCheckoutStorage(returnIdentity, acceptance(staged), {
      ...scope,
      fence: { ...captureFence, leaseId: guid(304) },
    }),
  ).rejects.toThrow("fence changed");
  expect(calls).toHaveLength(start);

  for (const observation of [
    {
      presence: "present",
      inventoryComplete: true,
      directoryPresent: true,
      vm,
    },
    { presence: "absent", inventoryComplete: false, directoryPresent: false },
    { presence: "absent", inventoryComplete: true, directoryPresent: true },
  ]) {
    inspections.push(observation);
    expect(await recovered.destroy(returnIdentity)).toMatchObject({
      presence: "unknown",
    });
  }
  for (const retry of [recovered, create()]) {
    expect(await retry.destroy(returnIdentity)).toMatchObject({
      presence: "absent",
      inventoryComplete: true,
      absentVmId: vmId,
    });
  }
  expect(calls.slice(start)).toHaveLength(5);
  for (const command of calls.slice(start)) {
    expect(command).toMatchObject({
      action: "inspect",
      vmId,
      verifyOwnedAbsence: true,
    });
  }
  expect(scope.verifyReplicas).toHaveBeenCalledOnce();
});

it("replays scoped acceptance only after verifying the original stop point and protected replicas", async () => {
  const { driver, calls, create } = await fixture();
  const allocationId = guid(201);
  await driver.reconcileCheckout(
    { ...request, identity: { ...identity, allocationId } },
    checkout,
  );
  const owner = { ...returnIdentity, allocationId };
  const capture: CapturePlan = {
    fence: fence(owner, operationId, guid(202)),
    targets: [
      {
        slot: { kind: "system" },
        parentVersionId: guid(203),
        replicaId: guid(204),
      },
    ],
    retainExecution: false,
  };
  const disks: { slotId: string; digest: string; sizeBytes: number }[] = [];
  const proof = await driver.captureStoppedCheckout(
    owner,
    vmId,
    capture,
    staging,
    async ({ target, file, stopPointId }) => {
      disks.push({
        slotId: file.slotId,
        digest: file.digest,
        sizeBytes: file.sizeBytes,
      });
      return {
        ...target,
        stopPointId,
        evidenceId: guid(205),
        logicalBytes: file.logicalBytes,
      };
    },
  );
  const receipt = { operationId, stopPointId: proof.stopPointId, disks };
  const verifyReplicas = vi.fn(async () => {});
  const scope = { fence: capture.fence, vmId, verifyReplicas };
  const recovered = create();
  const current = { ...owner, controlVersion: owner.controlVersion + 1 };
  await expect(
    recovered.captureStoppedCheckout(
      current,
      vmId,
      capture,
      staging,
      async ({ target, file, stopPointId }) => ({
        ...target,
        stopPointId,
        evidenceId: guid(205),
        logicalBytes: file.logicalBytes,
      }),
    ),
  ).resolves.toEqual(proof);
  await expect(
    recovered.acceptCheckoutStorage(owner, receipt, scope),
  ).rejects.toThrow("stale control version");
  for (const changed of [
    { ...scope, vmId: guid(206) },
    { ...scope, fence: { ...scope.fence, ticketId: guid(207) } },
    { ...scope, fence: { ...scope.fence, leaseId: guid(208) } },
    {
      ...scope,
      fence: {
        ...scope.fence,
        controlVersion: capture.fence.controlVersion - 1,
      },
    },
  ]) {
    await expect(
      recovered.acceptCheckoutStorage(current, receipt, changed),
    ).rejects.toThrow("fence changed");
  }
  await expect(
    recovered.acceptCheckoutStorage(
      current,
      {
        ...receipt,
        disks: disks.map((disk) => ({ ...disk, digest: digest("a") })),
      },
      scope,
    ),
  ).rejects.toThrow("does not cover");
  expect(verifyReplicas).not.toHaveBeenCalled();
  verifyReplicas.mockRejectedValueOnce(Error("protected replica missing"));
  await expect(
    recovered.acceptCheckoutStorage(current, receipt, scope),
  ).rejects.toThrow("replica missing");
  await expect(recovered.retireCheckout(current, operationId)).rejects.toThrow(
    "Storage accepts every disk",
  );

  await recovered.acceptCheckoutStorage(current, receipt, scope);
  const release = {
    releaseOperationId: guid(209),
    saveFence: capture.fence,
    vmId,
    replicaId: capture.targets[0]!.replicaId,
    digest: disks[0]!.digest,
    sizeBytes: disks[0]!.sizeBytes,
  };
  const readSelection: VmRetainedContentSelection = {
    readId: guid(210),
    identity: owner,
    saveFence: capture.fence,
    stopPointId: proof.stopPointId,
    slot: { kind: "system" },
    replicaId: release.replicaId,
    evidenceId: proof.disks[0]!.evidenceId,
    locationRef: win32.join(
      staging.path,
      ".hitchlet-checkout-handoffs",
      operationId,
      `replica-${release.replicaId}.vhdx`,
    ),
  };
  const readReplica = vi.fn(async () => {});
  const read = (selection: VmRetainedContentSelection) =>
    recovered.withRetainedReplica(
      selection,
      new AbortController().signal,
      readReplica,
    );
  await expect(read(readSelection)).rejects.toThrow(
    "accepted and retired stop point",
  );
  const eraseStage = vi.fn(async () => true);
  const releaseStage = () =>
    recovered.withRegistryStageRelease(
      owner,
      checkout.system.layers.at(-1)!.path,
      eraseStage,
    );
  await expect(releaseStage()).rejects.toThrow("stage still in use");
  const identify = vi.fn(async () => "device/inode/mtime");
  const erase = vi.fn(async (_files, _identity, _released: boolean) => {});
  const io = { identify, erase };
  await expect(
    recovered.releaseCheckoutReplica(current, release, io),
  ).rejects.toThrow("exact retired checkout owner");
  expect(identify).not.toHaveBeenCalled();
  expect(verifyReplicas).toHaveBeenLastCalledWith(staging, [
    { ...disks[0], replicaId: capture.targets[0]!.replicaId },
  ]);
  expect(
    await recovered.retireCheckout(current, operationId, vmId),
  ).toMatchObject({ presence: "absent" });
  await recovered.acceptCheckoutStorage(current, receipt, scope);
  expect(
    await recovered.retireCheckout(current, operationId, vmId),
  ).toMatchObject({ presence: "absent" });
  expect(await create().destroy(current)).toMatchObject({
    presence: "absent",
    absentVmId: vmId,
  });
  await expect(
    read({ ...readSelection, stopPointId: guid(211) }),
  ).rejects.toThrow("accepted and retired stop point");
  await expect(
    read({
      ...readSelection,
      saveFence: { ...readSelection.saveFence, leaseId: guid(212) },
    }),
  ).rejects.toThrow("accepted and retired stop point");
  await expect(
    read({
      ...readSelection,
      slot: { kind: "workspace", slotId: checkout.workspaces[0]!.slotId },
    }),
  ).rejects.toThrow("content slot or replica changed");
  expect(readReplica).not.toHaveBeenCalled();
  expect(verifyReplicas).toHaveBeenCalledTimes(2);
  expect(calls.filter(({ action }) => action === "remove")).toHaveLength(1);
  await expect(
    recovered.releaseCheckoutReplica(
      current,
      { ...release, replicaId: guid(210) },
      io,
    ),
  ).rejects.toThrow("does not match the captured replica");
  await expect(releaseStage()).rejects.toThrow("retained child");
  expect(eraseStage).not.toHaveBeenCalled();
  erase.mockRejectedValueOnce(Error("filesystem reply lost"));
  await expect(
    recovered.releaseCheckoutReplica(current, release, io),
  ).rejects.toThrow("reply lost");
  const released = await create().releaseCheckoutReplica(current, release, io);
  expect(released).toMatchObject({ ...release, presence: "absent" });
  await expect(releaseStage()).resolves.toBe(true);
  await expect(
    create().releaseCheckoutReplica(current, release, io),
  ).resolves.toEqual(released);
  await expect(
    create().releaseCheckoutReplica(
      current,
      { ...release, releaseOperationId: guid(211) },
      io,
    ),
  ).rejects.toThrow("release operation changed");
  expect(identify).toHaveBeenCalledOnce();
  expect(erase.mock.calls.map((call) => call[2])).toEqual([false, false, true]);
});

it("reopens published layers under a new working system and verifies reauthorization before boot", async () => {
  const { driver, calls } = await fixture();
  await driver.reconcileCheckout(request, checkout);
  const staged = await driver.stageCheckout(returnIdentity, {
    operationId,
    staging,
    slotIds,
    retainExecution: false,
  });
  await driver.acceptCheckoutStorage(returnIdentity, acceptance(staged));
  const target = {
    ...request,
    identity: { ...identity, allocationId: "cold" },
    linuxBootstrap: seed(3),
  };
  const plan = published(staged);
  expect(() => driver.reconcileCheckout(target, plan)).toThrow(
    "reauthorization",
  );
  const prepare = vi.fn(
    async ({ workingSystem }: { workingSystem: string }) => {
      expect(calls.at(-1)?.action).toBe("configure");
      expect(workingSystem).toContain("checkout-disks");
      expect(workingSystem).not.toContain(".hitchlet-checkout-handoffs");
    },
  );
  const cold = await driver.reconcileCheckout(target, plan, undefined, prepare);
  expect(cold.vm?.id).not.toBe(vmId);
  expect(prepare).toHaveBeenCalledOnce();
  expect(cold.vm?.diskPaths).toHaveLength(3);
  expect(calls.at(-1)?.checkout?.system.layers.at(-1)?.path).toBe(
    staged.disks[0]?.path,
  );
});

it("accepts a system-only lease and stages only the named slot on a separate lease", async () => {
  const { driver } = await fixture();
  const systemOnly = await driver.reconcileCheckout(request, {
    ...checkout,
    workspaces: [],
  });
  expect(systemOnly.vm?.diskPaths).toHaveLength(1);
  const composite = {
    ...request,
    identity: { ...identity, allocationId: "composite" },
  };
  await driver.reconcileCheckout(composite, checkout);
  const returning = {
    ...returnIdentity,
    allocationId: composite.identity.allocationId,
  };
  const slotId = checkout.workspaces[1]!.slotId;
  const staged = await driver.stageCheckout(returning, {
    operationId,
    staging,
    slotIds: [slotId],
    retainExecution: false,
  });
  expect(staged.disks.map((disk) => disk.slotId)).toEqual([slotId]);
  expect(staged.disks[0]?.parentDigest).toBe(mother.digest);
  await driver.acceptCheckoutStorage(returning, acceptance(staged));
  expect(await driver.retireCheckout(returning, operationId)).toMatchObject({
    presence: "absent",
  });
});

it("publishes a stopped proof for the exact replicas and preallocated checkout", async () => {
  const { driver } = await fixture();
  await driver.reconcileCheckout(request, checkout);
  const capture = {
    fence: fence(returnIdentity, operationId, guid(100)),
    retainExecution: true,
    checkoutId,
    targets: [
      {
        slot: { kind: "system" as const },
        parentVersionId: guid(110),
        replicaId: guid(111),
      },
      ...checkout.workspaces.map(({ slotId }, index) => ({
        slot: { kind: "workspace" as const, slotId },
        parentVersionId: guid(112 + index),
        replicaId: guid(114 + index),
      })),
    ],
  } satisfies CapturePlan;
  const execution = {
    checkpoint: checkpointRegistration,
    guestFlushOperationId: operationId,
  };
  const receive: Parameters<
    HyperVLocalDriver["captureStoppedCheckout"]
  >[4] = async ({ target, stopPointId, file }) => ({
    ...target,
    stopPointId,
    logicalBytes: file.logicalBytes,
    evidenceId: guid(116),
  });
  await expect(
    driver.captureStoppedCheckout(
      returnIdentity,
      vmId,
      capture,
      staging,
      async (input) => ({ ...(await receive(input)), replicaId: guid(117) }),
      execution,
    ),
  ).rejects.toThrow("receiver evidence changed");
  await expect(
    driver.captureStoppedCheckout(
      returnIdentity,
      vmId,
      capture,
      staging,
      receive,
      execution,
    ),
  ).resolves.toEqual({
    fence: capture.fence,
    stopPointId,
    disks: capture.targets.map((target) => ({
      ...target,
      stopPointId,
      evidenceId: guid(116),
      logicalBytes: 1_048_576,
    })),
    nativeCheckpoint: {
      ...checkpointRegistration,
      checkoutId,
      stopPointId,
      nativeIdentityId: vmId,
      compatibilityId: digest("a"),
    },
  });
  await expect(
    driver.captureStoppedCheckout(
      returnIdentity,
      vmId,
      { ...capture, checkoutId: guid(117) },
      staging,
      receive,
      execution,
    ),
  ).rejects.toThrow("Hyper-V checkout return changed");
});

it("recovers one native resume through reply loss and rejects a second lease", async () => {
  const { driver, calls, f, create } = await fixture();
  await driver.reconcileCheckout(request, checkout);
  const staged = await driver.stageCheckout(returnIdentity, {
    operationId,
    staging,
    slotIds,
    retainExecution: true,
    guestFlushOperationId: operationId,
  });
  await driver.acceptCheckoutStorage(returnIdentity, acceptance(staged));
  const target = {
    ...request,
    identity: { ...identity, allocationId: "restored" },
    linuxBootstrap: seed(3),
  };
  const plan = published(staged);
  const rekey = vi.fn(async () => {
    expect(calls.at(-1)?.checkoutResume?.phase).toBe("start");
    const guest = {
      identity: target.identity,
      vmId,
      ...seed(3),
      guestOs: "linux" as const,
      architecture: "amd64" as const,
    };
    const { clientPublicKey: _, ...proof } = guest;
    return {
      request: guest,
      receipt: {
        ...proof,
        status: "applied" as const,
        hostPublicKey: keys(4).publicKey,
        hostKeyFingerprint: keys(4).fingerprint,
        observedAt: new Date().toISOString(),
      },
    };
  });
  const executionFence = {
    checkpoint: {
      ...checkpointRegistration,
      checkoutId,
      stopPointId,
      nativeIdentityId: vmId,
      compatibilityId: digest("a"),
    },
    previous: fence(returnIdentity, operationId, guid(100)),
    next: fence(target.identity, guid(120), guid(121)),
    previousAccessRevoked: true as const,
    writesFenced: true as const,
    writableBranchId: guid(122),
    evidenceId: guid(123),
  };
  const access = { fence: vi.fn(async () => executionFence), rekey };
  await expect(
    driver.restoreCheckoutExecution(
      returnIdentity,
      target,
      plan,
      "off",
      access,
    ),
  ).resolves.toMatchObject({ mode: "disk" });
  const mismatch = { ...target, switchName: "different network" };
  await expect(
    driver.restoreCheckoutExecution(
      returnIdentity,
      mismatch,
      plan,
      "require",
      access,
    ),
  ).rejects.toThrow("configuration_changed");
  f.rejectResume = true;
  await expect(
    driver.restoreCheckoutExecution(
      returnIdentity,
      target,
      plan,
      "prefer",
      access,
    ),
  ).resolves.toMatchObject({
    mode: "disk",
    reason: "hyperv_saved_execution_native_verification_failed",
  });
  f.rejectResume = false;
  access.fence.mockResolvedValueOnce({
    ...executionFence,
    next: executionFence.previous,
  });
  await expect(
    driver.restoreCheckoutExecution(
      returnIdentity,
      target,
      plan,
      "prefer",
      access,
    ),
  ).resolves.toMatchObject({
    mode: "disk",
    reason: "hyperv_execution_lease_fence_unverified",
  });
  f.lostStart = true;
  await expect(
    driver.restoreCheckoutExecution(
      returnIdentity,
      target,
      plan,
      "require",
      access,
    ),
  ).rejects.toThrow("reply lost");
  expect(await driver.inspect(target.identity)).toMatchObject({
    presence: "unknown",
  });
  const contender = {
    ...target,
    identity: { ...target.identity, allocationId: "also-restored" },
  };
  await expect(
    driver.restoreCheckoutExecution(
      returnIdentity,
      contender,
      plan,
      "prefer",
      access,
    ),
  ).resolves.toMatchObject({
    mode: "disk",
    reason: "hyperv_saved_execution_already_claimed",
  });
  const resumed = await create().restoreCheckoutExecution(
    returnIdentity,
    target,
    plan,
    "require",
    access,
  );
  expect(resumed).toMatchObject({
    mode: "execution",
    inspection: {
      vm: { id: vmId, linuxHostPublicKey: keys(4).publicKey },
      bootstrapStatus: "applied",
    },
  });
  expect(rekey).toHaveBeenCalledOnce();
  await expect(
    driver.retireCheckout(returnIdentity, operationId),
  ).rejects.toThrow("Storage accepts every disk");
  expect(await driver.destroy(returnIdentity)).toMatchObject({
    presence: "unknown",
    reason: "checkout_return_fenced",
  });
  expect(await driver.inspect(returnIdentity)).toMatchObject({
    presence: "unknown",
  });
  expect(await driver.inspect(target.identity)).toMatchObject({
    presence: "present",
    vm: { id: vmId },
  });
});

const pwsh = windowsPowerShell();
it.skipIf(
  spawnSync(pwsh, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"])
    .status !== 0,
)(
  "runs the bundled PowerShell disk and stop-point fixtures",
  () => {
    const fixturePath = fileURLToPath(
      new URL("fixtures/hyperv-checkout.ps1", import.meta.url),
    );
    expect(
      execFileSync(pwsh, ["-NoProfile", "-File", fixturePath], {
        encoding: "utf8",
      }).trim(),
    ).toBe("verified");
  },
  30_000,
);
