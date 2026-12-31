import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import {
  hyperVRuntimeFactsRequestSchema,
  hyperVCheckoutReplicaReleaseProofSchema,
  type HyperVRuntimeFacts,
  type HyperVTemplateProof,
} from "@hitchlet/contracts/internal";
import {
  createHyperVCheckoutQualificationPort,
  confirmHyperVCheckoutReplicaAbsent,
  createHyperVCheckoutReclaimPort,
  type HyperVCheckoutQualificationAuthority,
  type HyperVCheckoutReclaimAuthority,
} from "../src/bootstrap/providers/hyperv/hyperv-checkout-operations.js";

const now = Date.now();
const controllerEpoch = 5;
const installationId = randomUUID();
const runtimeIdentityId = randomUUID();
const activeConnectionRevisionId = randomUUID();
const nativeRuntimeNamespaceId = randomUUID();
const hyperVVersion = "10.0.26100.1";
const storage = {
  kind: "local" as const,
  path: "D:\\VMs",
  backingId: "a".repeat(64),
};
const runtimeProfile = {
  switchName: "Default Switch",
  managementDenyRevisionId: randomUUID(),
  managementDenyRules: [],
};
const network = {
  id: randomUUID(),
  policy_json: JSON.stringify({
    tartMode: "trusted_nat",
    allowedEgress: [],
    allowedIngressSourceCidrs: [],
    ipv6: "disabled",
  }),
};
const secrets = {
  async get() {
    throw Error("Expected the authenticated device revision");
  },
};

function facts(templates: HyperVTemplateProof[] = []): HyperVRuntimeFacts {
  return {
    available: true,
    hostOS: "windows",
    hostArchitecture: "AMD64",
    hostCpuCount: 8,
    hostMemoryBytes: 8 * 2 ** 30,
    storageLocation: storage,
    storageAvailableMiB: 8_192,
    switchNames: [runtimeProfile.switchName],
    nativeRuntimeNamespaceId,
    hyperVVersion,
    implementedOperations: [],
    templates,
  };
}

function device(current: HyperVRuntimeFacts) {
  const exchangeJson = vi.fn(async (path: string, payload: unknown) => {
    expect(path).toBe("/v1/hyperv/facts");
    const request = hyperVRuntimeFactsRequestSchema.parse(payload);
    expect(request).toMatchObject({
      installationId,
      runtimeIdentityId,
      storagePath: storage.path,
    });
    return {
      requestNonce: request.requestNonce,
      installationId: request.installationId,
      runtimeIdentityId: request.runtimeIdentityId,
      facts: current,
    };
  });
  const forRevision = vi.fn(async () => ({ exchangeJson }));
  return { forRevision, exchangeJson };
}

function image(
  name: string,
  guestOs: "linux" | "windows",
  sizeBytes: number,
  hash: string,
) {
  const artifactDigest = "sha256:" + hash.repeat(64);
  const proof: HyperVTemplateProof = {
    name,
    artifactDigest,
    template: {
      configPath: win32.join("C:\\Templates", name + ".vmcx"),
      configSha256: hash.repeat(64),
      architecture: "amd64",
      generation: 2,
      guestOs,
    },
    proofKind: "sealed_export_bundle_v1",
    sealedAt: "2026-01-01T00:00:00Z",
    checkoutSystem: {
      path: win32.join("C:\\Templates", name + ".vhdx"),
      digest: artifactDigest,
      dataWriteGuid: randomUUID(),
    },
    checkoutSystemSizeBytes: sizeBytes,
  };
  const row = {
    id: randomUUID(),
    artifact_ref: name,
    content_digest: artifactDigest,
    guest_os: guestOs,
    architecture: "amd64",
    minimum_cpu_millis: 1_001n,
    minimum_memory_mib: 480n,
    minimum_scratch_mib: 32n,
    access_recipe_json: JSON.stringify({
      account: "probe",
      ports: [22],
      accessProtocols: ["ssh"],
      discovery: "guest_ipv4",
      readiness: "authenticated_ssh",
    }),
    requirements_json: JSON.stringify({
      bootstrap: {
        mechanism: "hyperv-guest-bootstrap-v1",
        contractVersion: "1",
        identityReset: true,
      },
    }),
  };
  return { row, proof };
}

function authority(
  artifacts: HyperVCheckoutQualificationAuthority["artifacts"],
): HyperVCheckoutQualificationAuthority {
  return {
    installationId,
    controllerEpoch,
    nodeId: randomUUID(),
    runtimeIdentityId,
    nativeRuntimeNamespaceId,
    backendKind: "hyperv",
    activeConnectionRevisionId,
    runtimeProfile,
    facts: { nativeRuntimeNamespaceId, hyperVVersion },
    deadlineMs: now + 60_000,
    storage: { ...storage, revisionId: randomUUID() },
    artifacts,
    networks: [network],
    capacity: { cpuMillis: 3_000, memoryMiB: 1_024, scratchMiB: 640 },
  };
}

const qualificationInput = [
  { nodeId: randomUUID() },
  { challengeId: randomUUID() },
] as unknown as Parameters<
  ReturnType<typeof createHyperVCheckoutQualificationPort>["resolve"]
>;

it("uses the smallest eligible live-sealed Linux artifact and the exact registered network and backing", async () => {
  const selected = image("linux-small", "linux", 800_000, "b");
  const larger = image("linux-big", "linux", 900_000, "c");
  const windows = image("windows-small", "windows", 400_000, "d");
  const unregistered = image("linux-unregistered", "linux", 100_000, "e");
  const stale = image("linux-stale", "linux", 200_000, "e");
  let current = authority([
    windows.row,
    larger.row,
    selected.row,
    { ...stale.row, content_digest: "sha256:" + "a".repeat(64) },
  ]);
  const devices = device(
    facts([
      selected.proof,
      larger.proof,
      windows.proof,
      unregistered.proof,
      stale.proof,
    ]),
  );
  const port = createHyperVCheckoutQualificationPort(
    { readQualificationAuthority: async () => current },
    secrets,
    controllerEpoch,
    () => now,
    devices,
  );
  const scope = await port.resolve(...qualificationInput);
  expect(devices.forRevision).toHaveBeenCalledWith(
    activeConnectionRevisionId,
    "hyperv",
  );
  expect(scope).toMatchObject({
    artifactId: selected.row.id,
    artifactRef: selected.proof.name,
    artifactDigest: selected.proof.artifactDigest,
    connectionRevisionId: activeConnectionRevisionId,
    guestOs: "linux",
    guestAccount: "probe",
    resources: { cpus: 2, memoryMiB: 512 },
    storage: { ...current.storage, requiredMiB: 320 },
    network: {
      revisionId: network.id,
      switchName: runtimeProfile.switchName,
      isolation: "trusted",
    },
    workspaceLogicalBytes: 64 * 2 ** 20,
  });
  current = {
    ...current,
    capacity: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
  };
  await expect(scope!.revalidate()).resolves.toBeUndefined();
  current = { ...current, artifacts: [larger.row] };
  await expect(scope!.revalidate()).rejects.toThrow(
    "qualification claim changed",
  );
});

it("keeps a stale native namespace, absent switch, and inadequate headroom unqualified", async () => {
  const selected = image("linux-small", "linux", 800_000, "b");
  const current = authority([selected.row]);
  const observed = facts([selected.proof]);
  async function resolve(
    input: HyperVCheckoutQualificationAuthority,
    live: HyperVRuntimeFacts,
  ) {
    return createHyperVCheckoutQualificationPort(
      { readQualificationAuthority: async () => input },
      secrets,
      controllerEpoch,
      () => now,
      device(live),
    ).resolve(...qualificationInput);
  }
  await expect(
    resolve(current, { ...observed, nativeRuntimeNamespaceId: randomUUID() }),
  ).resolves.toBeUndefined();
  await expect(
    resolve(current, { ...observed, switchNames: ["Other Switch"] }),
  ).resolves.toBeUndefined();
  await expect(
    resolve(current, { ...observed, storageAvailableMiB: 319 }),
  ).resolves.toBeUndefined();
  await expect(
    resolve(
      { ...current, capacity: { ...current.capacity, cpuMillis: 1_999 } },
      observed,
    ),
  ).resolves.toBeUndefined();
  await expect(
    resolve(
      {
        ...current,
        networks: [{ ...network, policy_json: '{"tartMode":"isolated"}' }],
      },
      observed,
    ),
  ).resolves.toBeUndefined();
});

it("binds reclaim to the original native handoff and authorized alias on the current connection", async () => {
  const allocationId = randomUUID();
  const saveFence = {
    operationId: randomUUID(),
    ticketId: randomUUID(),
    leaseId: randomUUID(),
    allocationId,
    generation: 1,
    controlVersion: 7,
  };
  const replicaId = randomUUID();
  const locationRef = win32.join(
    storage.path,
    ".hitchlet-checkout-handoffs",
    saveFence.operationId,
    `replica-${replicaId}.vhdx`,
  );
  const digest = "sha256:" + "b".repeat(64);
  const parentDigest = "sha256:" + "c".repeat(64);
  const dataWriteGuid = randomUUID();
  const parentDataWriteGuid = randomUUID();
  const sizeBytes = 4096;
  const nativeVmId = randomUUID();
  const nativeReceipt = {
    slotId: randomUUID(),
    replicaId,
    locationRef,
    digest,
    sizeBytes,
    chargedBytes: sizeBytes,
    dataWriteGuid,
    parentDigest,
    parentDataWriteGuid,
    layers: [
      {
        path: "C:\\Template\\base.vhdx",
        digest: parentDigest,
        dataWriteGuid: parentDataWriteGuid,
      },
      { path: locationRef, digest, dataWriteGuid },
    ],
  };
  const original = {
    installationId,
    runtimeIdentityId,
    connectionRevisionId: randomUUID(),
    allocationId,
    generation: 1,
    controlVersion: 8,
    operationId: randomUUID(),
    purpose: "tenant" as const,
  };
  const releaseOperationId = randomUUID();
  const authorized: HyperVCheckoutReclaimAuthority = {
    installationId,
    controllerEpoch,
    runtimeIdentityId,
    nativeRuntimeNamespaceId,
    backendKind: "hyperv",
    activeConnectionRevisionId,
    runtimeProfile,
    deadlineMs: now + 60_000,
    original,
    saveFence,
    releaseOperationId,
    replicaId,
    locationRef,
    storage,
    evidence: JSON.stringify({ nativeVmId, nativeReceipt }),
  };
  let current = authorized;
  const devices = device(facts());
  const port = createHyperVCheckoutReclaimPort(
    {
      readReclaimAuthority: async () => current,
      absent: vi.fn(),
      unknown: vi.fn(),
    },
    secrets,
    controllerEpoch,
    () => now,
    devices,
  );
  const grant = { replicaId } as unknown as Parameters<typeof port.resolve>[0];
  const scope = await port.resolve(grant);
  expect(devices.forRevision).toHaveBeenCalledExactlyOnceWith(
    activeConnectionRevisionId,
    "hyperv",
  );
  expect(scope).toMatchObject({
    original,
    release: {
      releaseOperationId,
      saveFence,
      vmId: nativeVmId,
      replicaId,
      digest,
      sizeBytes,
    },
  });
  current = { ...authorized, locationRef: "D:\\VMs\\unrelated.vhdx" };
  await expect(scope!.revalidate()).rejects.toThrow("reclaim grant changed");
  await expect(port.resolve(grant)).resolves.toBeUndefined();
  current = {
    ...authorized,
    evidence: {
      nativeVmId,
      nativeReceipt: { ...nativeReceipt, replicaId: randomUUID() },
    },
  };
  await expect(port.resolve(grant)).resolves.toBeUndefined();
  expect(devices.exchangeJson).toHaveBeenCalledTimes(1);
});

it("settles the identical native absence fence regardless of JSON member order and rejects every mismatch", () => {
  const fence = {
    operationId: randomUUID(),
    ticketId: randomUUID(),
    leaseId: randomUUID(),
    allocationId: randomUUID(),
    generation: 1,
    controlVersion: 7,
  };
  const grantId = randomUUID(),
    replicaId = randomUUID();
  const grant: Parameters<typeof confirmHyperVCheckoutReplicaAbsent>[0] = {
    grantId,
    ownerId: randomUUID(),
    claimId: randomUUID(),
    target: { kind: "version", id: randomUUID() },
    replicaId,
    locationRef: "D:\\VMs\\retained.vhdx",
    origin: {
      backendKind: "hyperv",
      nodeId: randomUUID(),
      nativeRuntimeNamespaceId,
      identity: {
        installationId,
        runtimeIdentityId,
        connectionRevisionId: activeConnectionRevisionId,
        allocationId: fence.allocationId,
        generation: fence.generation,
        operationId: randomUUID(),
        controlVersion: 8,
        purpose: "tenant",
      },
      saveFence: {
        controlVersion: fence.controlVersion,
        generation: fence.generation,
        allocationId: fence.allocationId,
        leaseId: fence.leaseId,
        ticketId: fence.ticketId,
        operationId: fence.operationId,
      },
    },
  };
  const proof = hyperVCheckoutReplicaReleaseProofSchema.parse({
    releaseOperationId: grantId,
    replicaId,
    saveFence: fence,
    vmId: randomUUID(),
    digest: "sha256:" + "a".repeat(64),
    sizeBytes: 152043520,
    evidenceId: randomUUID(),
    verifiedAtMs: now,
    presence: "absent",
  });
  expect(JSON.stringify(proof.saveFence)).not.toBe(
    JSON.stringify(grant.origin.saveFence),
  );
  const outcome = { kind: "absent", grant, evidenceId: proof.evidenceId };
  expect(confirmHyperVCheckoutReplicaAbsent(grant, proof)).toEqual(outcome);
  expect(confirmHyperVCheckoutReplicaAbsent(grant, proof)).toEqual(outcome);
  expect(
    confirmHyperVCheckoutReplicaAbsent(
      { ...grant, origin: { ...grant.origin, saveFence: fence } },
      proof,
    ),
  ).toEqual({
    ...outcome,
    grant: { ...grant, origin: { ...grant.origin, saveFence: fence } },
  });
  for (const field of [
    "operationId",
    "ticketId",
    "leaseId",
    "allocationId",
    "generation",
    "controlVersion",
  ] as const) {
    const value =
      typeof fence[field] === "number"
        ? Number(fence[field]) + 1
        : randomUUID();
    expect(
      confirmHyperVCheckoutReplicaAbsent(grant, {
        ...proof,
        saveFence: { ...proof.saveFence, [field]: value },
      }),
    ).toEqual({ kind: "unknown" });
  }
  expect(
    confirmHyperVCheckoutReplicaAbsent(grant, {
      ...proof,
      saveFence: {
        ...proof.saveFence,
        unexpected: true,
      } as typeof proof.saveFence,
    }),
  ).toEqual({ kind: "unknown" });
  expect(
    confirmHyperVCheckoutReplicaAbsent(grant, {
      ...proof,
      releaseOperationId: randomUUID(),
    }),
  ).toEqual({ kind: "unknown" });
  expect(
    confirmHyperVCheckoutReplicaAbsent(grant, {
      ...proof,
      replicaId: randomUUID(),
    }),
  ).toEqual({ kind: "unknown" });
});
