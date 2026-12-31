import { createHash, randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import ssh2 from "ssh2";
import { canonicalJson } from "@hitchlet/contracts/internal";
import type {
  CapturePlan,
  HyperVCheckout,
  HyperVCheckoutCaptureResult,
  HyperVCheckoutProvision,
  HyperVInspection,
  HyperVRequest,
  HyperVRuntimeFacts,
  HyperVVhdxLayer,
  VmAllocationIdentity,
  HyperVCheckoutReplicaReleaseProof,
  StoppedCheckoutProof,
} from "@hitchlet/contracts/internal";
import type {
  HyperVSshEndpointPort,
  HyperVSshRelayProfile,
} from "./hyperv-provider.js";
import type { HyperVRuntimeHttpClient } from "./hyperv-runtime-client.js";
import { verifyHyperVCheckoutAccess } from "./hyperv-checkout-readiness.js";
import { hyperVSshKeyFingerprint } from "./hyperv-ssh-readiness.js";
import { hyperVTemplateProofMatches } from "./template-proof.js";

/** The Controller resolves this only under the current, bounded qualification claim. */
export type HyperVCheckoutQualificationScope = Readonly<{
  runtime: HyperVRuntimeHttpClient;
  facts: HyperVRuntimeFacts;
  installationId: string;
  runtimeIdentityId: string;
  connectionRevisionId: string;
  nativeRuntimeNamespaceId: string;
  controllerEpoch: number;
  challengeHash: string;
  hyperVVersion: string;
  artifactId: string;
  artifactRef: string;
  artifactDigest: string;
  guestOs: "linux" | "windows";
  storage: NonNullable<HyperVRequest["engineStorage"]> & { backingId: string };
  resources: HyperVRequest["resources"];
  network: Readonly<{
    revisionId: string;
    switchName: string;
    isolation: "trusted";
    enforcePolicy: false;
    managedProject: false;
  }>;
  guestAccount: string;
  workspaceLogicalBytes: number;
  deadlineMs: number;
  sshRelay?: HyperVSshRelayProfile;
  revalidate(): Promise<void>;
}>;

export type HyperVCheckoutQualificationEvidence = Readonly<{
  installationId: string;
  runtimeIdentityId: string;
  connectionRevisionId: string;
  nativeRuntimeNamespaceId: string;
  controllerEpoch: number;
  challengeHash: string;
  hyperVVersion: string;
  artifactId: string;
  artifactDigest: string;
  guestOs: "linux" | "windows";
  storageBackingId: string;
  resources: HyperVRequest["resources"];
  workspaceLogicalBytes: number;
  network: HyperVCheckoutQualificationScope["network"];
  cases: readonly [CheckoutCaseEvidence, CheckoutCaseEvidence];
  verifiedAtMs: number;
}>;

type CheckoutCaseEvidence = Readonly<{
  workspaceSlotCount: 0 | 2;
  sourceVmId: string;
  resumedVmId: string;
  capturePlan: CapturePlan;
  stopped: StoppedCheckoutProof;
  restoredDisks: readonly Readonly<{ replicaId: string; evidenceId: string }>[];
  cleanupEvidenceId: string;
}>;

/** IDs commit to the authenticated observations without publishing guest or host secrets. */
export function hyperVQualificationEvidenceId(
  stage: string,
  proof: unknown,
): string {
  const digest = createHash("sha256")
    .update(canonicalJson(["hyperv.checkout", stage, proof]))
    .digest();
  // RFC 9562 UUIDv8 preserves the existing evidence ID format for a SHA-256 fingerprint.
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString("hex", 0, 16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function bindHyperVRestoredDisks(
  stopped: StoppedCheckoutProof,
  readback: Readonly<{ slots: readonly string[]; hostKeyFingerprint: string }>,
  context: Readonly<{ challengeHash: string; vmId: string; token: string }>,
): CheckoutCaseEvidence["restoredDisks"] {
  const observed = new Set(readback.slots);
  if (
    observed.size !== stopped.disks.length ||
    observed.size !== readback.slots.length
  )
    throw Error("Hyper-V qualification restored disk readback is incomplete");
  return stopped.disks.map((disk) => {
    const slot = disk.slot.kind === "system" ? "system" : disk.slot.slotId;
    if (!observed.delete(slot))
      throw Error("Hyper-V qualification restored disk readback changed");
    return {
      replicaId: disk.replicaId,
      evidenceId: hyperVQualificationEvidenceId("restore", {
        ...context,
        stopPointId: stopped.stopPointId,
        disk,
        hostKeyFingerprint: readback.hostKeyFingerprint,
      }),
    };
  });
}

function newIdentity(
  scope: HyperVCheckoutQualificationScope,
): VmAllocationIdentity {
  return {
    installationId: scope.installationId,
    runtimeIdentityId: scope.runtimeIdentityId,
    connectionRevisionId: scope.connectionRevisionId,
    allocationId: randomUUID(),
    operationId: randomUUID(),
    generation: 1,
    controlVersion: 1,
    purpose: "validation",
  };
}

export async function verifyHyperVCheckoutQualification(
  scope: HyperVCheckoutQualificationScope,
  endpoints?: HyperVSshEndpointPort,
  now: () => number = Date.now,
): Promise<HyperVCheckoutQualificationEvidence> {
  await scope.revalidate();
  const { facts, storage } = scope;
  const seal = facts.templates.find(({ name }) => name === scope.artifactRef);
  if (
    !seal?.checkoutSystem ||
    !scope.artifactId ||
    scope.controllerEpoch < 1 ||
    !/^[a-f0-9]{64}$/.test(scope.challengeHash) ||
    !scope.network.revisionId ||
    !scope.network.switchName ||
    scope.network.isolation !== "trusted" ||
    scope.network.managedProject ||
    scope.network.enforcePolicy ||
    facts.hyperVVersion !== scope.hyperVVersion ||
    facts.storageLocation?.backingId !== storage.backingId ||
    facts.storageLocation.kind !== storage.kind ||
    facts.storageLocation.path.toLowerCase() !== storage.path.toLowerCase() ||
    !facts.hostCpuCount ||
    !facts.hostMemoryBytes ||
    scope.resources.cpus > facts.hostCpuCount ||
    scope.resources.memoryMiB * 2 ** 20 > facts.hostMemoryBytes ||
    !hyperVTemplateProofMatches(facts, {
      nativeRuntimeNamespaceId: scope.nativeRuntimeNamespaceId,
      artifactRef: scope.artifactRef,
      digest: scope.artifactDigest,
      architecture: "amd64",
      guestOs: scope.guestOs,
    })
  )
    throw Error("Hyper-V qualification scope has no matching live evidence");
  if (scope.sshRelay && !endpoints)
    throw Error("Hyper-V qualification relay is unavailable");

  const activeDeadline = scope.deadlineMs - 20_000;
  const probe = scope.runtime.withEarlierDeadline(activeDeadline);
  async function checkActive() {
    if (now() >= activeDeadline)
      throw Error("Hyper-V checkout qualification deadline reached");
    await scope.revalidate();
  }
  const fullBacking = {
    path: storage.path,
    kind: storage.kind,
    backingId: storage.backingId,
  };
  const checkNative = (result: HyperVInspection, vmId?: string) => {
    const { vm } = result;
    if (
      result.presence !== "present" ||
      !result.inventoryComplete ||
      !vm ||
      (vmId && vm.id !== vmId) ||
      vm.state !== "running" ||
      !vm.templateParentsVerified ||
      vm.dynamicMemory ||
      vm.cpus !== scope.resources.cpus ||
      vm.memoryMiB !== scope.resources.memoryMiB ||
      result.requestedEnvironment?.guestOs !== scope.guestOs ||
      result.requestedEnvironment.architecture !== "amd64"
    )
      throw Error("Hyper-V qualification VM or limits changed");
    return vm;
  };

  async function boot(
    identity: VmAllocationIdentity,
    provision: HyperVCheckoutProvision,
  ) {
    await checkActive();
    const key = ssh2.utils.generateKeyPairSync("ed25519");
    const guest = {
      nonce: randomUUID(),
      account: scope.guestAccount,
      clientPublicKey: key.public,
      clientPublicKeyFingerprint: hyperVSshKeyFingerprint(key.public),
    };
    const result = await probe.reconcileCheckout(
      {
        identity,
        resources: scope.resources,
        engineStorage: storage,
        template: seal!.template,
        switchName: scope.network.switchName,
        ...(scope.guestOs === "linux" && { linuxBootstrap: guest }),
      },
      provision,
    );
    const vm = checkNative(result);
    if (vm.diskPaths.length !== provision.volumes.workspaces.length + 1)
      throw Error("Hyper-V qualification native slot count changed");
    return { vmId: vm.id, guest, privateKey: key.private };
  }

  async function verifyGuest(
    identity: VmAllocationIdentity,
    started: Awaited<ReturnType<typeof boot>>,
    workspaces: HyperVCheckout["workspaces"],
    token: string,
    phase: "write" | "read",
  ) {
    for (;;) {
      await checkActive();
      const inspection = await probe.bootstrapApply({
        identity,
        vmId: started.vmId,
        ...started.guest,
        guestOs: scope.guestOs,
        architecture: "amd64",
      });
      if (inspection.bootstrapStatus === "applied") {
        const receipt = inspection.bootstrapReceipt;
        const vm = checkNative(inspection, started.vmId);
        if (
          !receipt ||
          receipt.vmId !== vm.id ||
          receipt.nonce !== started.guest.nonce ||
          receipt.account !== started.guest.account ||
          receipt.clientPublicKeyFingerprint !==
            started.guest.clientPublicKeyFingerprint ||
          hyperVSshKeyFingerprint(receipt.hostPublicKey) !==
            receipt.hostKeyFingerprint ||
          vm.switchNames.length !== 1 ||
          vm.switchNames[0] !== scope.network.switchName
        )
          throw Error("Hyper-V qualification guest or network binding changed");
        const host = vm.ipv4.find(isIPv4);
        if (host) {
          const address = scope.sshRelay
            ? await endpoints!.ensure({
                identity,
                vmId: vm.id,
                guestHost: host,
                profile: scope.sshRelay,
                deadlineMs: activeDeadline,
              })
            : { host, port: 22 };
          try {
            const slots = await verifyHyperVCheckoutAccess(
              {
                ...address,
                username: receipt.account,
                privateKey: started.privateKey,
                hostPublicKey: receipt.hostPublicKey,
                hostKeyFingerprint: receipt.hostKeyFingerprint,
                clientPublicKeyFingerprint:
                  started.guest.clientPublicKeyFingerprint,
                deadlineMs: activeDeadline,
              },
              scope.guestOs,
              workspaces,
              undefined,
              { phase, token },
            );
            return { slots, hostKeyFingerprint: receipt.hostKeyFingerprint };
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !== "Hyper-V SSH readiness connection failed"
            )
              throw error;
          }
        }
      }
      await delay(Math.max(1, Math.min(750, activeDeadline - now())));
    }
  }

  async function destroy(identity: VmAllocationIdentity, vmId?: string) {
    await scope.revalidate();
    await endpoints?.close(identity);
    const before = await scope.runtime.inspect(identity, vmId);
    const orphan =
      before.presence === "unknown" &&
      before.inventoryComplete &&
      before.reason === "owned_files_remain";
    const removed = await scope.runtime.destroy(
      identity,
      orphan ? vmId : undefined,
    );
    const after = await scope.runtime.inspect(identity, vmId);
    if (
      removed.presence !== "absent" ||
      after.presence !== "absent" ||
      !after.inventoryComplete ||
      (vmId !== undefined && after.absentVmId !== vmId)
    )
      throw Error("Hyper-V qualification VM cleanup unconfirmed");
    return after;
  }

  async function runCase(
    workspaceSlotCount: 0 | 2,
    base: HyperVVhdxLayer,
  ): Promise<CheckoutCaseEvidence> {
    await checkActive();
    const previous = newIdentity(scope);
    const next = newIdentity(scope);
    const workspaceSeed = workspaceSlotCount
      ? await probe.prepareCheckoutWorkspaceSeed(previous, {
          storage: fullBacking,
          guestOs: scope.guestOs,
          logicalBytes: scope.workspaceLogicalBytes,
        })
      : undefined;
    const volumes: HyperVCheckout = {
      system: { slotId: randomUUID(), source: "template", layers: [base] },
      workspaces: Array.from({ length: workspaceSlotCount }, (_, index) => ({
        slotId: randomUUID(),
        diskId: randomUUID(),
        partitionId: randomUUID(),
        name: "Qualification " + String(index + 1),
        source: "template",
        layers: [workspaceSeed!.layer],
        ...(workspaceSeed!.initializeFilesystem && {
          initializeFilesystem: workspaceSeed!.initializeFilesystem,
        }),
      })),
    };
    const token = randomUUID();
    let sourceVmId: string | undefined;
    let resumedVmId: string | undefined;
    let usedNext = false;
    let capture: CapturePlan | undefined;
    let got: HyperVCheckoutCaptureResult | undefined;
    let sourceAbsence: HyperVInspection | undefined;
    let resumedAbsence: HyperVInspection | undefined;
    let restoredDisks: CheckoutCaseEvidence["restoredDisks"] | undefined;
    const releaseIds = new Map<string, string>();
    const replicaAbsences: HyperVCheckoutReplicaReleaseProof[] = [];

    async function accept() {
      if (!capture || !got || !sourceVmId)
        throw Error("Hyper-V qualification has no stopped handoff");
      // This handoff contains only the qualification's own disposable disks.
      const result = await scope.runtime.acceptCheckoutStorage(
        previous,
        sourceVmId,
        capture.fence,
        {
          operationId: capture.fence.operationId,
          stopPointId: got.proof.stopPointId,
          disks: got.replicas.map(({ slotId, digest, sizeBytes }) => ({
            slotId,
            digest,
            sizeBytes,
          })),
        },
      );
      if (
        result.presence !== "absent" ||
        !result.inventoryComplete ||
        result.absentVmId !== sourceVmId
      )
        throw Error("Hyper-V qualification source absence unconfirmed");
      sourceAbsence = result;
    }
    try {
      const initial = await boot(previous, { volumes });
      sourceVmId = initial.vmId;
      await verifyGuest(previous, initial, volumes.workspaces, token, "write");
      await endpoints?.close(previous);
      await checkActive();
      capture = {
        fence: {
          operationId: randomUUID(),
          ticketId: randomUUID(),
          leaseId: randomUUID(),
          allocationId: previous.allocationId,
          generation: previous.generation,
          controlVersion: previous.controlVersion,
        },
        checkoutId: randomUUID(),
        retainExecution: false,
        targets: [
          {
            slot: { kind: "system" },
            parentVersionId: randomUUID(),
            replicaId: randomUUID(),
          },
          ...volumes.workspaces.map(({ slotId }) => ({
            slot: { kind: "workspace" as const, slotId },
            parentVersionId: randomUUID(),
            replicaId: randomUUID(),
          })),
        ],
      };
      got = await probe.captureStoppedCheckout(
        previous,
        sourceVmId,
        capture,
        fullBacking,
      );
      await accept();
      const system = got.replicas.find(
        ({ slotId }) => slotId === volumes.system.slotId,
      );
      if (
        !system ||
        system.workspace ||
        got.replicas.length !== workspaceSlotCount + 1 ||
        got.proof.disks.some(
          (disk) =>
            disk.slot.kind === "workspace" &&
            disk.logicalBytes !== scope.workspaceLogicalBytes,
        )
      )
        throw Error("Hyper-V qualification capture omitted an expected disk");
      const workspaces = volumes.workspaces.map(
        ({ initializeFilesystem: _, ...slot }) => {
          const replica = got?.replicas.find(
            ({ slotId }) => slotId === slot.slotId,
          );
          if (
            !replica?.workspace ||
            slot.diskId !== replica.workspace.diskId ||
            slot.partitionId !== replica.workspace.partitionId
          )
            throw Error("Hyper-V qualification workspace identity changed");
          return {
            ...slot,
            source: "version" as const,
            layers: replica.layers,
          };
        },
      );
      usedNext = true;
      const resumed = await boot(next, {
        volumes: {
          system: {
            ...volumes.system,
            source: "version",
            layers: system.layers,
          },
          workspaces,
        },
        retainedSystemAccess: {
          systemDigest: system.digest,
          previousAccessRevoked: true,
          writesFenced: true,
          evidenceId: got.proof.stopPointId,
        },
      });
      resumedVmId = resumed.vmId;
      if (resumedVmId === sourceVmId)
        throw Error("Hyper-V qualification reused the old VM");
      const readback = await verifyGuest(
        next,
        resumed,
        workspaces,
        token,
        "read",
      );
      restoredDisks = bindHyperVRestoredDisks(got.proof, readback, {
        challengeHash: scope.challengeHash,
        vmId: resumedVmId,
        token,
      });
    } finally {
      if (usedNext) resumedAbsence = await destroy(next, resumedVmId);
      if (!sourceAbsence) {
        if (capture && sourceVmId) {
          await scope.revalidate();
          got ??= await scope.runtime.captureStoppedCheckout(
            previous,
            sourceVmId,
            capture,
            fullBacking,
          );
          await accept();
        } else await destroy(previous, sourceVmId);
      }
      if (got && capture && sourceVmId) {
        for (const { replicaId, digest, sizeBytes } of got.replicas) {
          await scope.revalidate();
          const releaseOperationId = releaseIds.get(replicaId) ?? randomUUID();
          releaseIds.set(replicaId, releaseOperationId);
          const proof = await scope.runtime.releaseCheckoutReplica(previous, {
            releaseOperationId,
            saveFence: capture.fence,
            vmId: sourceVmId,
            replicaId,
            digest,
            sizeBytes,
          });
          replicaAbsences.push(proof);
        }
      }
    }
    if (
      !got ||
      !capture ||
      !sourceVmId ||
      !resumedVmId ||
      !sourceAbsence ||
      !resumedAbsence ||
      !restoredDisks ||
      replicaAbsences.length !== workspaceSlotCount + 1
    )
      throw Error("Hyper-V qualification cleanup evidence is incomplete");
    return {
      workspaceSlotCount,
      sourceVmId,
      resumedVmId,
      capturePlan: capture,
      stopped: got.proof,
      restoredDisks,
      cleanupEvidenceId: hyperVQualificationEvidenceId("cleanup", {
        sourceAbsence,
        resumedAbsence,
        replicaAbsences,
      }),
    };
  }

  const systemOnly = await runCase(0, seal.checkoutSystem);
  const multiple = await runCase(2, seal.checkoutSystem);
  await scope.revalidate();
  const verifiedAtMs = now();
  if (verifiedAtMs >= scope.deadlineMs)
    throw Error("Hyper-V qualification expired");
  return {
    installationId: scope.installationId,
    runtimeIdentityId: scope.runtimeIdentityId,
    connectionRevisionId: scope.connectionRevisionId,
    nativeRuntimeNamespaceId: scope.nativeRuntimeNamespaceId,
    controllerEpoch: scope.controllerEpoch,
    challengeHash: scope.challengeHash,
    hyperVVersion: scope.hyperVVersion,
    artifactId: scope.artifactId,
    artifactDigest: scope.artifactDigest,
    guestOs: scope.guestOs,
    storageBackingId: scope.storage.backingId,
    resources: scope.resources,
    workspaceLogicalBytes: scope.workspaceLogicalBytes,
    network: scope.network,
    cases: [systemOnly, multiple],
    verifiedAtMs,
  };
}
