import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { CheckoutDiskSet, ResourceContract } from "@hitchlet/contracts";
import type {
  CapturePlan,
  CheckoutOperationFence,
  ExecutionRestoreFenceProof,
  FrozenNetworkIntent,
  NativeCheckpointRef,
  StoppedCheckoutProof,
  TartRuntimeActionRequest,
} from "@hitchlet/contracts/internal";
import {
  TartExecutionProvider,
  type TartCheckoutPort,
} from "../src/tart-provider.js";
import { TartRuntimeHttpClient } from "../src/tart-runtime-client.js";

const current: CheckoutOperationFence = {
  operationId: randomUUID(),
  ticketId: randomUUID(),
  leaseId: randomUUID(),
  allocationId: randomUUID(),
  generation: 1,
  controlVersion: 3,
};

const checkpoint: NativeCheckpointRef = {
  checkpointId: "checkpoint",
  checkoutId: "checkout",
  stopPointId: "stop",
  registrationId: "registration",
  capabilityId: "capability",
  identityAuthorityId: "authority",
  nativeIdentityId: "native-vm",
  compatibilityId: "native-configuration",
  scope: { kind: "same_host", hostId: "host" },
};

const plan: CapturePlan = {
  fence: current,
  checkoutId: checkpoint.checkoutId,
  retainExecution: true,
  targets: [
    {
      slot: { kind: "system" },
      parentVersionId: randomUUID(),
      replicaId: randomUUID(),
    },
    {
      slot: { kind: "workspace", slotId: "code" },
      parentVersionId: "code-v1",
      replicaId: "code-new",
    },
  ],
};

it("requires a proof for every reserved disk at the same write-stop point", async () => {
  const diskProofs = plan.targets.map((target) => ({
    ...target,
    stopPointId: checkpoint.stopPointId,
    evidenceId: target.replicaId + "-evidence",
    logicalBytes: 32768,
  }));
  const proof: StoppedCheckoutProof = {
    fence: current,
    stopPointId: checkpoint.stopPointId,
    disks: diskProofs,
    nativeCheckpoint: checkpoint,
  };
  const capture = vi
    .fn()
    .mockResolvedValueOnce({ ...proof, disks: diskProofs.slice(1) })
    .mockResolvedValueOnce({
      ...proof,
      disks: diskProofs.map((disk) =>
        disk.slot.kind === "workspace"
          ? { ...disk, stopPointId: "different-stop" }
          : disk,
      ),
    })
    .mockResolvedValueOnce({
      ...proof,
      disks: [diskProofs[0], { ...diskProofs[1], replicaId: "other" }],
    })
    .mockResolvedValueOnce(proof);
  const provider = fixture({
    captureStoppedCheckout: capture,
    restoreNative: unavailable,
  });
  await expect(provider.captureStoppedCheckout(plan)).rejects.toThrow(
    "write-stop proof",
  );
  await expect(provider.captureStoppedCheckout(plan)).rejects.toThrow(
    "reserved target",
  );
  await expect(provider.captureStoppedCheckout(plan)).rejects.toThrow(
    "reserved target",
  );
  await expect(provider.captureStoppedCheckout(plan)).resolves.toEqual(proof);
  expect(capture).toHaveBeenLastCalledWith(plan);
});

it("binds native handoff to distinct leases and the exact incoming placement", async () => {
  const next: CheckoutOperationFence = {
    ...current,
    operationId: "restore-2",
    ticketId: "ticket-2",
    leaseId: "lease-2",
    allocationId: "allocation-2",
  };
  const disks: CheckoutDiskSet = {
    systemVersionId: "system-v2",
    workspaces: [{ slotId: "code", name: "Code", versionId: "code-v2" }],
  };
  const network: FrozenNetworkIntent = {
    isolation: "trusted",
    enforcePolicy: false,
    networkProfileId: "profile",
    networkProfileRevisionId: "revision",
  };
  const resources: ResourceContract = {
    request: { cpuMillis: 4000, memoryMiB: 4096, scratchMiB: 2048 },
    limit: { cpuMillis: 4000, memoryMiB: 4096, scratchMiB: 2048 },
    scratchEnforcement: "best_effort",
    isolation: "virtual_machine",
    accelerators: [],
  };
  const proof: ExecutionRestoreFenceProof = {
    checkpoint,
    previous: current,
    next,
    previousAccessRevoked: true,
    writesFenced: true,
    writableBranchId: "new-writable-branch",
    evidenceId: "verified-activation",
  };
  const restore = vi
    .fn()
    .mockResolvedValueOnce({ ...proof, next: { ...next, generation: 99 } })
    .mockResolvedValueOnce(proof);
  const provider = fixture({
    restoreNative: restore,
    captureStoppedCheckout: unavailable,
  });
  await expect(
    provider.restoreNative(
      checkpoint,
      current,
      current,
      disks,
      network,
      resources,
    ),
  ).rejects.toThrow("unavailable for this lease");
  expect(restore).not.toHaveBeenCalled();
  await expect(
    provider.restoreNative(
      checkpoint,
      current,
      next,
      disks,
      network,
      resources,
    ),
  ).rejects.toThrow("did not match the new lease");
  await expect(
    provider.restoreNative(
      checkpoint,
      current,
      next,
      disks,
      network,
      resources,
    ),
  ).resolves.toEqual(proof);
  expect(restore).toHaveBeenLastCalledWith(
    checkpoint,
    current,
    next,
    disks,
    network,
    resources,
  );
});

it("publishes only a complete native disk observation for the authorized verification target", async () => {
  const storage = {
    path: "/fixture/apfs",
    kind: "local" as const,
    backingId: "b".repeat(64),
    revisionId: randomUUID(),
  };
  const nativeRuntimeId = randomUUID();
  const target = {
    installationId: "installation",
    nodeId: "tart-node",
    machineId: "tart-machine",
    runtimeIdentityId: "runtime-identity",
    nativeRuntimeId,
    connectionId: "connection",
    connectionRevisionId: "revision",
    configJson: "{}",
    controllerEpoch: 3,
    nodeVersion: 1,
    backendKind: "tart" as const,
    engineStorageJson: JSON.stringify(storage),
  };
  const challenge = {
    ...target,
    verificationId: randomUUID(),
    registrationId: randomUUID(),
  };
  const capturePlan: CapturePlan = {
    fence: current,
    targets: plan.targets.slice(0, 1),
    retainExecution: false,
  };
  const stopPointId = randomUUID();
  const stopped: StoppedCheckoutProof = {
    fence: current,
    stopPointId,
    disks: capturePlan.targets.map((target) => ({
      ...target,
      stopPointId,
      evidenceId: randomUUID(),
      logicalBytes: 1,
    })),
  };
  const restoredDisks = stopped.disks.map(({ replicaId }) => ({
    replicaId,
    evidenceId: randomUUID(),
  }));
  const evidenceId = randomUUID();
  const networkEvidenceId = randomUUID();
  const cleanupEvidenceId = randomUUID();
  let complete = false;
  const exchangeJson = vi.fn(async (_path, input: unknown) => {
    const request = input as TartRuntimeActionRequest;
    if (request.action.kind !== "checkout.verify")
      throw Error("unexpected runtime action");
    return {
      ...replyTo(request),
      result: {
        kind: "checkout.verified",
        identity: request.action.request.identity,
        challengeId: request.action.challengeId,
        result: {
          status: "verified",
          evidenceId,
          capturePlan,
          stopped,
          networkEvidenceId,
          cleanupEvidenceId,
          restoredDisks: complete ? restoredDisks : [],
          workspaceSlotCount: 0,
          networkMode: "trusted_nat",
          verifiedAtMs: Date.now(),
          storage: {
            path: storage.path,
            kind: storage.kind,
            backingId: storage.backingId,
          },
        },
      },
    };
  });
  const runtime = new TartRuntimeHttpClient({
    transport: { exchangeJson },
    installationId: target.installationId,
    runtimeIdentityId: target.runtimeIdentityId,
    expectedNativeRuntimeNamespaceId: nativeRuntimeId,
    controllerEpoch: 3,
    deadlineMs: Date.now() + 120_000,
  });
  const provider = fixture({
    captureStoppedCheckout: unavailable,
    restoreNative: unavailable,
    resolveVerificationRuntime: async () => ({
      runtime,
      probes: [
        {
          workspaceSlotCount: 0,
          artifactDigest: "sha256:" + "c".repeat(64),
          request: {
            template: {
              source: "local",
              name: "fixture",
              guestOS: "darwin",
              guestArch: "arm64",
              configSha256: "d".repeat(64),
            },
            resources: { cpus: 2, memoryMiB: 2048 },
            engineStorage: { ...storage, requiredMiB: 0 },
            network: {
              mode: "trusted_nat",
              enforcement: "tart_nat",
              ipv6: "not_enforced",
              contractHash: "sha256:" + "e".repeat(64),
              grantId: "grant",
              revisionId: "network",
              frozenPlatformDenyRevisionId: "deny",
              platformDenyRevisionId: "deny",
              allowedEgress: [],
              allowedIngressSourceCidrs: [],
              accessSourceCidrs: ["0.0.0.0/0"],
              accessPorts: [22],
              managementDenyRules: [],
            },
          },
        },
      ],
    }),
  });
  expect(
    await provider.verifyCheckoutCapabilities(
      { ...target, controllerEpoch: 4 },
      challenge,
    ),
  ).toBeUndefined();
  expect(exchangeJson).not.toHaveBeenCalled();
  expect(
    await provider.verifyCheckoutCapabilities(target, challenge),
  ).toBeUndefined();
  complete = true;
  const observed = await provider.verifyCheckoutCapabilities(target, challenge);
  expect(observed).toMatchObject({
    source: challenge,
    combinations: [
      {
        guestOs: "macos",
        architecture: "arm64",
        accelerators: [],
        network: {
          isolation: "trusted",
          enforcePolicy: false,
          managedProject: false,
        },
        capturePlan,
        stopped,
        restoredDisks,
        networkEvidenceId,
        cleanupEvidenceId,
      },
    ],
  });
  expect(observed?.combinations[0]?.executionRestore).toBeUndefined();
  expect(await provider.verifyCheckoutCapabilities(target, challenge)).toEqual(
    observed,
  );
});

it("keeps the native release operation stable under a new authorized Storage claim", async () => {
  const nativeRuntimeNamespaceId = randomUUID();
  const identity = {
    installationId: "installation",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "revision",
    allocationId: current.allocationId,
    generation: current.generation,
    controlVersion: current.controlVersion,
    operationId: "original-native-operation",
    purpose: "tenant" as const,
  };
  const grant = {
    grantId: "grant",
    ownerId: "owner",
    claimId: "claim",
    replicaId: "replica",
    locationRef: `tart-local:${nativeRuntimeNamespaceId}:${"e".repeat(64)}:0`,
    target: { kind: "version" as const, id: "retained-version" },
    origin: {
      backendKind: "tart" as const,
      nodeId: "node",
      nativeRuntimeNamespaceId,
      identity,
      saveFence: current,
    },
  };
  const evidenceId = randomUUID();
  const operationIds: string[] = [];
  const runtime = new TartRuntimeHttpClient({
    transport: {
      async exchangeJson(_path, input) {
        const request = input as TartRuntimeActionRequest;
        const action = request.action;
        if (action.kind !== "checkout.release")
          throw Error("unexpected runtime action");
        expect(action.saveFence).toEqual(current);
        expect(action.identity).toEqual(identity);
        operationIds.push(action.operationId);
        return {
          ...replyTo(request),
          result: {
            kind: "checkout.released",
            identity,
            operationId: action.operationId,
            saveFence: current,
            replica: { ...action.replica, chargedBytes: 8192 },
            presence: "absent",
            evidenceId,
          },
        };
      },
    },
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
    expectedNativeRuntimeNamespaceId: nativeRuntimeNamespaceId,
    controllerEpoch: 5,
    deadlineMs: Date.now() + 60_000,
  });
  const resolveReclaimRuntime = vi.fn(async () => runtime);
  const provider = fixture({
    captureStoppedCheckout: unavailable,
    restoreNative: unavailable,
    resolveReclaimRuntime,
  });
  expect(
    await provider.reclaimStorageReplica({
      ...grant,
      target: { kind: "checkpoint", id: "checkpoint" },
    }),
  ).toEqual({ kind: "unsupported" });
  expect(
    await provider.reclaimStorageReplica({
      ...grant,
      origin: { ...grant.origin, nativeRuntimeNamespaceId: randomUUID() },
    }),
  ).toEqual({ kind: "unknown" });
  expect(resolveReclaimRuntime).not.toHaveBeenCalled();
  expect(await provider.reclaimStorageReplica(grant)).toEqual({
    kind: "absent",
    grant,
    evidenceId,
  });
  const retry = { ...grant, grantId: "new-grant", claimId: "new-claim" };
  expect(await provider.reclaimStorageReplica(retry)).toEqual({
    kind: "absent",
    grant: retry,
    evidenceId,
  });
  expect(resolveReclaimRuntime).toHaveBeenNthCalledWith(2, retry);
  expect(operationIds).toEqual([expect.any(String), operationIds[0]]);
});

function replyTo({
  requestNonce,
  installationId,
  runtimeIdentityId,
}: TartRuntimeActionRequest) {
  return { requestNonce, installationId, runtimeIdentityId };
}

function fixture(checkout: TartCheckoutPort): TartExecutionProvider {
  return new TartExecutionProvider({
    checkout,
    resolveRuntime: unavailable,
    resolveCleanupRuntime: unavailable,
    accessMaterials: { getOrCreate: unavailable, readExisting: unavailable },
    ssh: { verify: unavailable },
  });
}

async function unavailable(): Promise<never> {
  throw new Error("unexpected port call");
}
