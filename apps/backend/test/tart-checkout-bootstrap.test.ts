import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { TartRuntimeFactsRequest } from "@hitchlet/contracts/internal";
import type { RuntimeAgentJsonTransport } from "@hitchlet/runtime-client";
import {
  createTartCheckoutBootstrap,
  type TartCheckoutBootstrapBindings,
} from "../src/bootstrap/providers/tart/tart-checkout-bootstrap.js";

const now = Date.now();
const id = randomUUID();
const namespace = randomUUID();
const storage = {
  path: "/tart/retained",
  kind: "local" as const,
  backingId: "a".repeat(64),
  revisionId: randomUUID(),
};
const profile = {
  runtimeAgent: {
    id,
    baseUrl: "https://runtime.invalid",
    tokenSecretRef: "secret:" + "a".repeat(32),
    caSecretRef: "secret:" + "b".repeat(32),
    clientCertSecretRef: "secret:" + "c".repeat(32),
    clientKeySecretRef: "secret:" + "d".repeat(32),
  },
  managementDenyRevisionId: id,
  managementDenyRules: [],
};
const target = {
  installationId: randomUUID(),
  runtimeIdentityId: randomUUID(),
  connectionRevisionId: randomUUID(),
  connectionId: randomUUID(),
  nodeId: randomUUID(),
  machineId: randomUUID(),
  nativeRuntimeId: namespace,
  nodeVersion: 3,
  controllerEpoch: 5,
  backendKind: "tart" as const,
  engineStorageJson: JSON.stringify(storage),
  configJson: JSON.stringify({
    executionMode: "tart",
    runtimeProfile: profile,
  }),
};
const challenge = {
  ...target,
  verificationId: randomUUID(),
  registrationId: randomUUID(),
};
const artifactRef = "registered-template";
const artifactDigest = "sha256:" + "b".repeat(64);
const natRevision = randomUUID();
const reclaimRevision = randomUUID();

it("uses a registered artifact and authorized NAT revision for probes on the exact backing", async () => {
  const { port, authority, forRevision, exchangeJson } = fixture(512);
  const resolved = await port.resolveVerificationRuntime!(target, challenge);
  expect(authority.qualification).toHaveBeenCalledWith(target, challenge);
  expect(forRevision).toHaveBeenCalledWith(
    target.connectionRevisionId,
    "tart",
    false,
    expect.any(Function),
  );
  expect(exchangeJson).toHaveBeenCalledOnce();
  expect(exchangeJson).toHaveBeenCalledWith(
    "/v1/tart/facts",
    expect.objectContaining({
      installationId: target.installationId,
      runtimeIdentityId: target.runtimeIdentityId,
      storagePath: storage.path,
    }),
    expect.any(Number),
  );
  expect(
    resolved?.probes.map(({ workspaceSlotCount }) => workspaceSlotCount),
  ).toEqual([0, 2]);
  expect(resolved?.probes[1]).toMatchObject({
    artifactDigest,
    request: {
      template: { name: artifactRef, guestOS: "darwin" },
      engineStorage: { ...storage, requiredMiB: 512 },
      resources: { cpus: 2, memoryMiB: 2048 },
      network: {
        grantId: challenge.verificationId,
        revisionId: natRevision,
        mode: "trusted_nat",
        enforcement: "tart_nat",
        ipv6: "not_enforced",
        accessSourceCidrs: [],
      },
    },
  });
  expect(resolved?.probes[0]?.request.engineStorage?.requiredMiB).toBe(128);
  expect(resolved?.probes[1]?.request).not.toHaveProperty("identity");
});

it("limits probes to current headroom and refuses a replaced storage backing", async () => {
  const { port, readback, capacity } = fixture(511);
  expect(
    (await port.resolveVerificationRuntime!(target, challenge))?.probes.map(
      ({ workspaceSlotCount }) => workspaceSlotCount,
    ),
  ).toEqual([0]);
  capacity.cpuMillis = 1500;
  expect(
    await port.resolveVerificationRuntime!(target, challenge),
  ).toBeUndefined();
  capacity.cpuMillis = 2000;
  readback.backingId = "d".repeat(64);
  expect(
    await port.resolveVerificationRuntime!(target, challenge),
  ).toBeUndefined();
});

it("reclaims through the current same-native revision and rechecks the Storage grant", async () => {
  const { port, authority, forRevision, exchangeJson, expire } = fixture(512);
  const identity = {
    installationId: target.installationId,
    runtimeIdentityId: target.runtimeIdentityId,
    connectionRevisionId: target.connectionRevisionId,
    allocationId: randomUUID(),
    generation: 1,
    controlVersion: 2,
    operationId: randomUUID(),
    purpose: "tenant" as const,
  };
  const grant = {
    grantId: randomUUID(),
    ownerId: randomUUID(),
    claimId: randomUUID(),
    replicaId: randomUUID(),
    locationRef: "tart-local:" + namespace + ":" + "c".repeat(64) + ":0",
    target: { kind: "version" as const, id: randomUUID() },
    origin: {
      backendKind: "tart" as const,
      nodeId: target.nodeId,
      nativeRuntimeNamespaceId: namespace,
      identity,
      saveFence: {
        allocationId: identity.allocationId,
        generation: identity.generation,
        controlVersion: identity.controlVersion,
        operationId: randomUUID(),
        ticketId: randomUUID(),
        leaseId: randomUUID(),
      },
    },
  };
  const runtime = await port.resolveReclaimRuntime!(grant);
  expect(authority.reclaimScope).toHaveBeenLastCalledWith(grant);
  expect(forRevision).toHaveBeenCalledWith(
    reclaimRevision,
    "tart",
    true,
    expect.any(Function),
  );
  expect(runtime).toBeDefined();
  expire();
  await expect(
    runtime!.releaseCheckout(identity, randomUUID(), grant.origin.saveFence, {
      replicaId: grant.replicaId,
      locationRef: grant.locationRef,
    }),
  ).rejects.toThrow("Tart Storage reclaim authority changed");
  expect(exchangeJson).toHaveBeenCalledOnce();
});

function fixture(scratchMiB: number) {
  const capacity = { cpuMillis: 2000, memoryMiB: 2048, scratchMiB };
  const { revisionId: _, ...readback } = storage;
  const facts = {
    nativeRuntimeNamespaceId: namespace,
    tartVersion: "2.fixture",
    hostOS: "macos",
    hostArch: "arm64",
    hostCpuCount: 8,
    hostMemoryBytes: 16 * 1024 ** 3,
    storageLocation: readback,
    templates: [
      {
        templateRef: {
          name: artifactRef,
          source: "local",
          guestOS: "darwin",
          guestArch: "arm64",
          configSha256: "f".repeat(64),
        },
        artifactDigest,
        proofKind: "sealed_local_bundle_v1",
        sealedAt: new Date(now - 1).toISOString(),
      },
    ],
  };
  const exchangeJson = vi.fn<RuntimeAgentJsonTransport["exchangeJson"]>(
    async (path, payload) => {
      if (path !== "/v1/tart/facts")
        throw new Error("unexpected native action");
      const { requestNonce, installationId, runtimeIdentityId } =
        payload as TartRuntimeFactsRequest;
      return { requestNonce, installationId, runtimeIdentityId, facts };
    },
  );
  let active = true;
  const scope = {
    installationId: target.installationId,
    controllerEpoch: target.controllerEpoch,
    nodeId: target.nodeId,
    runtimeIdentityId: target.runtimeIdentityId,
    nativeRuntimeNamespaceId: namespace,
    backendKind: "tart" as const,
    activeConnectionRevisionId: target.connectionRevisionId,
    runtimeProfile: profile,
    deadlineMs: now + 60_000,
    facts,
    storage,
    capacity,
    artifacts: [
      {
        id: randomUUID(),
        artifact_ref: artifactRef,
        content_digest: artifactDigest,
        guest_os: "macos",
        architecture: "arm64",
        minimum_cpu_millis: 1500,
        minimum_memory_mib: 2048,
        minimum_scratch_mib: 128,
        access_recipe_json: JSON.stringify({
          accessProtocols: ["ssh"],
          ports: [22],
          account: "admin",
          allowedSourceCidrs: [],
          discovery: "guest_ipv4",
          readiness: "authenticated_ssh",
        }),
        requirements_json: JSON.stringify({
          bootstrap: {
            mechanism: "tart-guest-bootstrap-v1",
            contractVersion: "1",
            identityReset: true,
          },
          requiredCapabilities: [],
        }),
      },
    ],
    networks: ["isolated", "trusted_nat"].map((tartMode) => ({
      id: tartMode === "trusted_nat" ? natRevision : randomUUID(),
      policy_json: JSON.stringify({
        tartMode,
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        ipv6: "disabled",
      }),
    })),
  };
  const authority = {
    qualification: vi.fn(async () => (active ? scope : undefined)),
    reclaimScope: vi.fn<TartCheckoutBootstrapBindings["reclaimScope"]>(
      async (grant) =>
        active
          ? {
              ...scope,
              activeConnectionRevisionId: reclaimRevision,
              identity: grant.origin.identity,
              evidence: {},
            }
          : undefined,
    ),
  };
  const forRevision = vi.fn(async () => ({ exchangeJson }));
  const port = createTartCheckoutBootstrap({
    authority,
    devices: { forRevision },
    secrets: {
      get: async () => {
        throw new Error("unexpected secret read");
      },
    },
    controllerEpoch: target.controllerEpoch,
    now: () => now,
  });
  return {
    port,
    authority,
    forRevision,
    exchangeJson,
    readback,
    capacity,
    expire: () => {
      active = false;
    },
  };
}
