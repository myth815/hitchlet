import { expect, it, vi } from "vitest";
import type { CheckoutDiskSet, ResourceContract } from "@hitchlet/contracts";
import type {
  CheckoutOperationFence,
  ExecutionRestoreFenceProof,
  FrozenNetworkIntent,
  NativeCheckpointRef,
  StoppedCheckoutProof,
} from "@hitchlet/contracts/internal";
import {
  TartExecutionProvider,
  type TartCapturePlan,
  type TartCheckoutPort,
} from "../src/tart-provider.js";

const current: CheckoutOperationFence = {
  operationId: "save-1",
  ticketId: "ticket-1",
  leaseId: "lease-1",
  allocationId: "allocation-1",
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

const plan: TartCapturePlan = {
  fence: current,
  checkoutId: checkpoint.checkoutId,
  retainExecution: true,
  targets: [
    {
      slot: { kind: "system" },
      parentVersionId: "system-v1",
      replicaId: "system-new",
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
