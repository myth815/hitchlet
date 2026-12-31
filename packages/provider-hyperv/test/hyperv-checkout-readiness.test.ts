import { expect, it, vi } from "vitest";
import { verifyHyperVCheckoutAccess } from "../src/hyperv-checkout-readiness.js";
import {
  bindHyperVRestoredDisks,
  verifyHyperVCheckoutQualification,
} from "../src/hyperv-checkout-qualification.js";
import { HyperVRuntimeHttpClient } from "../src/hyperv-runtime-client.js";
import type { StoppedCheckoutProof } from "@hitchlet/contracts/internal";

const ssh = {
  host: "192.0.2.10",
  port: 22,
  username: "workspace",
  privateKey: "key",
  hostPublicKey: "server key",
  hostKeyFingerprint: "server fingerprint",
  clientPublicKeyFingerprint: "client fingerprint",
  deadlineMs: Date.now() + 10_000,
};
const a = {
  slotId: "10000000-0000-4000-8000-000000000001",
  diskId: "10000000-0000-4000-8000-000000000002",
  partitionId: "10000000-0000-4000-8000-000000000003",
};
const b = {
  slotId: "10000000-0000-4000-8000-000000000004",
  diskId: "10000000-0000-4000-8000-000000000005",
  partitionId: "10000000-0000-4000-8000-000000000006",
};

it("requires authenticated read-back evidence for the system and every named slot", async () => {
  const run = vi.fn(async (_input, command: string) => {
    expect(command).toContain(`/mnt/hitchlet-workspaces/$slot`);
    expect(command).toContain(a.partitionId);
    expect(command).toContain(b.partitionId);
    expect(command).toContain(`test "$(cat -- "$file")" = "$token"`);
    return {
      stdout: `${a.slotId}\n${b.slotId}\nsystem\n`,
      stderr: "",
      exitCode: 0,
    };
  });
  await expect(
    verifyHyperVCheckoutAccess(ssh, "linux", [a, b], run),
  ).resolves.toEqual([a.slotId, b.slotId, "system"]);
  expect(run).toHaveBeenCalledWith(ssh, expect.any(String), "Hyper-V");
  run.mockResolvedValueOnce({
    stdout: `${a.slotId}\nsystem\n`,
    stderr: "",
    exitCode: 0,
  });
  await expect(
    verifyHyperVCheckoutAccess(ssh, "linux", [a, b], run),
  ).rejects.toThrow("incomplete");
});

it("binds each restored slot to its original replica and refuses partial or substituted readbacks", () => {
  const stopped: StoppedCheckoutProof = {
    fence: {
      operationId: a.slotId,
      ticketId: a.diskId,
      leaseId: a.partitionId,
      allocationId: b.slotId,
      generation: 1,
      controlVersion: 1,
    },
    stopPointId: b.diskId,
    disks: [
      {
        slot: { kind: "system" },
        parentVersionId: a.diskId,
        replicaId: a.partitionId,
        stopPointId: b.diskId,
        logicalBytes: 1,
        evidenceId: b.partitionId,
      },
      {
        slot: { kind: "workspace", slotId: a.slotId },
        parentVersionId: b.partitionId,
        replicaId: b.slotId,
        stopPointId: b.diskId,
        logicalBytes: 1,
        evidenceId: a.diskId,
      },
    ],
  };
  const readback = {
    slots: [a.slotId, "system"],
    hostKeyFingerprint: "pinned guest",
  };
  const context = {
    challengeHash: "a".repeat(64),
    vmId: b.partitionId,
    token: b.slotId,
  };
  const result = bindHyperVRestoredDisks(stopped, readback, context);
  expect(result.map(({ replicaId }) => replicaId)).toEqual(
    stopped.disks.map(({ replicaId }) => replicaId),
  );
  expect(new Set(result.map(({ evidenceId }) => evidenceId)).size).toBe(2);
  expect(bindHyperVRestoredDisks(stopped, readback, context)).toEqual(result);
  expect(
    bindHyperVRestoredDisks(stopped, readback, { ...context, vmId: a.slotId }),
  ).not.toEqual(result);
  for (const slots of [
    ["system"],
    [b.slotId, "system"],
    ["system", "system"],
  ]) {
    expect(() =>
      bindHyperVRestoredDisks(stopped, { ...readback, slots }, context),
    ).toThrow("readback");
  }
});

it("checks the Windows home and refuses a slot that aliases any preceding volume", async () => {
  const run = vi.fn(async (_input, command: string) => {
    const program = Buffer.from(command.split(" ").at(-1)!, "base64").toString(
      "utf16le",
    );
    expect(program).toContain("checkout_home_off_system_disk");
    expect(program).toContain("checkout_workspace_volume_reused");
    expect(program).toContain("[IO.File]::ReadAllText($file)");
    return { stdout: `${a.slotId}\nsystem\n`, stderr: "", exitCode: 0 };
  });
  await verifyHyperVCheckoutAccess(ssh, "windows", [a], run);
});

it("finds no qualification evidence and performs no native mutation for an unavailable host", async () => {
  const exchangeJson = vi.fn(async () => {
    throw Error("native action was dispatched");
  });
  const deadlineMs = Date.now() + 90_000;
  const binding = {
    installationId: "controller",
    runtimeIdentityId: "runtime",
    controllerEpoch: 4,
    deadlineMs,
  };
  await expect(
    verifyHyperVCheckoutQualification({
      ...binding,
      runtime: new HyperVRuntimeHttpClient({
        ...binding,
        transport: { exchangeJson },
      }),
      facts: {
        available: false,
        hostArchitecture: "AMD64",
        nativeRuntimeNamespaceId: a.slotId,
        implementedOperations: [],
        templates: [],
      },
      nativeRuntimeNamespaceId: a.slotId,
      connectionRevisionId: a.diskId,
      challengeHash: "0".repeat(64),
      hyperVVersion: "1.0",
      artifactRef: "sealed",
      artifactDigest: "sha256:" + "b".repeat(64),
      guestOs: "windows",
      storage: {
        path: "D:\\qualification",
        kind: "local",
        backingId: "a".repeat(64),
        revisionId: b.diskId,
        requiredMiB: 1024,
      },
      resources: { cpus: 1, memoryMiB: 1024 },
      network: {
        revisionId: b.slotId,
        evidenceId: b.partitionId,
        switchName: "Qualification",
        isolation: "trusted",
        enforcePolicy: false,
        managedProject: false,
      },
      guestAccount: "workspace",
      workspaceLogicalBytes: 64 * 2 ** 20,
      revalidate: async () => {},
    }),
  ).rejects.toThrow("no matching live evidence");
  expect(exchangeJson).not.toHaveBeenCalled();
});
