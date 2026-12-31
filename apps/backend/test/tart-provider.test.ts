import { createHash } from "node:crypto";
import { createEd25519Fixture } from "./fixtures/ed25519.js";
import { expect, it } from "vitest";
import type {
  TartAllocationIdentity,
  TartGuestBootstrapReceipt,
  TartGuestBootstrapRequest,
  TartInspection,
  TartNetworkCleanupReceipt,
  TartNetworkPlan,
} from "@hitchlet/contracts/internal";
import { tartAllocationOwnerTuple } from "@hitchlet/contracts/internal";
import type {
  ProvisionPlan,
  ResourceJournal,
} from "@hitchlet/execution-contract";
import {
  TartExecutionProvider,
  tartNetworkPlanFor,
  type TartExecutionProviderOptions,
} from "@hitchlet/provider-tart/provider";
import { assertFactsMatchPlan } from "../src/bootstrap/providers/tart/tart-runtime-resolver.js";

function networkObservation(
  identity: TartAllocationIdentity,
  network: TartNetworkPlan,
  vmName: string,
  at = Date.now(),
) {
  if (network.mode === "trusted_nat")
    return {
      backend: "nat" as const,
      status: "not_enforced" as const,
      identity,
      revisionId: network.revisionId,
      contractHash: network.contractHash,
      vm: {
        vmName,
        device: "41",
        inode: "2048",
        macAddress: "02:00:00:00:00:41",
      },
      observedAt: new Date(at).toISOString(),
    };
  const readback = {
    allow: ["allow guest ssh"],
    block: ["block other"],
    // Native ruleCount is a compiled diagnostic and need not equal these arrays.
    ruleCount: 97,
  };
  return {
    backend: "softnet" as const,
    status: "policy_match" as const,
    identity,
    revisionId: network.revisionId,
    contractHash: network.contractHash,
    policyHash: softnetPolicyHash(readback),
    vm: {
      vmName,
      device: "41",
      inode: "2048",
      macAddress: "02:00:00:00:00:41",
    },
    process: { pid: 321, startedAt: new Date(at - 1000).toISOString() },
    control: { transport: "unix_stream_fd" as const, connected: true as const },
    readback,
    observedAt: new Date(at).toISOString(),
  };
}

function softnetPolicyHash(readback: {
  allow: readonly string[];
  block: readonly string[];
}) {
  return `sha256:${createHash("sha256")
    .update(
      JSON.stringify({
        allow: [...readback.allow].sort(),
        block: [...readback.block].sort(),
      }),
    )
    .digest("hex")}`;
}

function processExitedNetworkReceipt(
  identity: TartAllocationIdentity,
  network: TartNetworkPlan,
  vmName: string,
  at = Date.now(),
): TartNetworkCleanupReceipt {
  return {
    backend: "softnet",
    status: "process_exited",
    identity,
    revisionId: network.revisionId,
    contractHash: network.contractHash,
    vm: {
      vmName,
      device: "41",
      inode: "2048",
      macAddress: "02:00:00:00:00:41",
    },
    process: { pid: 321, startedAt: new Date(at - 1000).toISOString() },
    processExitObserved: true,
    vmStopped: true,
    observedAt: new Date(at).toISOString(),
  };
}

function removedNetworkReceipt(
  identity: TartAllocationIdentity,
  network: TartNetworkPlan,
  vmName: string,
  at = Date.now(),
): TartNetworkCleanupReceipt {
  return {
    backend: "softnet",
    status: "removed",
    identity,
    revisionId: network.revisionId,
    contractHash: network.contractHash,
    policyHash: `sha256:${"c".repeat(64)}`,
    vm: {
      vmName,
      device: "41",
      inode: "2048",
      macAddress: "02:00:00:00:00:41",
    },
    process: { pid: 321, startedAt: new Date(at - 1000).toISOString() },
    processExitObserved: true,
    readback: {
      allow: [],
      block: ["in 0.0.0.0/0", "out 0.0.0.0/0"],
      ruleCount: 2,
    },
    observedAt: new Date(at).toISOString(),
  };
}

it("reuses the frozen Tart bootstrap after a worker renewal and lost apply response", () =>
  exerciseTart(false));
it("pins a local NAT forward and reauthenticates a port change without republishing the guest", () =>
  exerciseTart(true));

async function exerciseTart(forwarded: boolean) {
  let localRuntime = forwarded;
  const probes: { host: string; port: number }[] = [];
  const client = createEd25519Fixture();
  const host = createEd25519Fixture();
  let fakeNow = Date.now();
  let renewals = 0;
  const plan: ProvisionPlan = {
    deadlineMs: null,
    provisionClaim: {
      signal: new AbortController().signal,
      renew: async () => fakeNow + 60_000 + ++renewals,
    },
    identity: {
      installationId: "install-tart",
      runtimeIdentityId: "runtime-tart",
      connectionRevisionId: "connection-rev-1",
      allocationId: "allocation-tart",
      generation: 1,
      operationId: "operation-tart",
      controlVersion: 1,
      purpose: "validation",
    },
    artifact: {
      id: "artifact-tart",
      ref: "local-vm-template",
      digest: `sha256:${"a".repeat(64)}`,
      guestOS: "linux",
      architecture: "arm64",
    },
    resources: {
      request: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 1024 },
      limit: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 1024 },
      scratchEnforcement: "best_effort",
      isolation: "virtual_machine",
      accelerators: [],
    },
    resolved: {
      id: "resolved-tart",
      contractHash: "sha256-contract-tart",
      selectionHash: "sha256-selection-tart",
      network: {
        grantId: "grant-tart",
        revisionId: "network-rev-1",
        frozenPlatformDenyRevisionId: "deny-frozen-1",
        platformDenyRevisionId: "deny-live-1",
        mode: forwarded ? "trusted_nat" : "isolated_vm",
        ipv6: forwarded ? "not_enforced" : "disabled",
        allowedEgress: [],
        allowedIngressSourceCidrs: ["192.0.2.0/24"],
        managementDenyRules: [],
        enforcement: forwarded ? "tart_nat" : "tart_agent",
        verificationRequired: !forwarded,
      },
      mounts: [],
    },
    accessProtocol: "ssh",
    bootstrap: {
      mechanism: "tart-guest-bootstrap-v1",
      contractVersion: "1",
      identityReset: true,
    },
    access: {
      accessProtocols: ["ssh"],
      ports: [22],
      account: "hitchlet",
      allowedSourceCidrs: ["192.0.2.0/24"],
      discovery: "guest_ipv4",
      readiness: "authenticated_ssh",
    },
  };
  const nativeRuntimeNamespaceId = "11111111-1111-4111-8111-111111111111";
  const facts = {
    nativeRuntimeNamespaceId,
    tartVersion: "2.41.1",
    hostOS: "macos" as const,
    hostArch: "arm64" as const,
    hostCpuCount: 8,
    hostMemoryBytes: 16 * 1024 * 1024 * 1024,
    templates: [
      {
        templateRef: {
          source: "local" as const,
          name: plan.artifact.ref,
          guestOS: "linux" as const,
          guestArch: "arm64" as const,
          configSha256: "b".repeat(64),
        },
        artifactDigest: plan.artifact.digest,
        proofKind: "sealed_local_bundle_v1" as const,
        sealedAt: new Date().toISOString(),
      },
    ],
  };
  const runtimeBinding = {
    installationId: plan.identity.installationId,
    runtimeIdentityId: plan.identity.runtimeIdentityId,
    connectionRevisionId: plan.identity.connectionRevisionId,
    nativeRuntimeNamespaceId,
    controllerEpoch: 1,
    profile: {},
    secrets: { get: async () => "unused-test-secret" },
  };
  expect(() => assertFactsMatchPlan(facts, runtimeBinding, plan)).not.toThrow();
  expect(() =>
    assertFactsMatchPlan(
      {
        ...facts,
        templates: [
          {
            ...facts.templates[0]!,
            artifactDigest: `sha256:${"c".repeat(64)}`,
          },
        ],
      },
      runtimeBinding,
      plan,
    ),
  ).toThrow("Tart sealed template proof does not match the frozen artifact");
  expect(() =>
    assertFactsMatchPlan(
      { ...facts, hostOS: "linux" as never },
      runtimeBinding,
      plan,
    ),
  ).toThrow("Tart Runtime Agent does not match the frozen plan");
  expect(() =>
    assertFactsMatchPlan(
      { ...facts, templates: [...facts.templates, ...facts.templates] },
      runtimeBinding,
      plan,
    ),
  ).toThrow("Frozen Tart template proof is unavailable or ambiguous");
  expect(() =>
    assertFactsMatchPlan(
      facts,
      runtimeBinding,
      plan,
      Date.parse(facts.templates[0]!.sealedAt) - 1,
    ),
  ).toThrow("Tart sealed template proof does not match the frozen artifact");
  const owner: TartAllocationIdentity = {
    installationId: plan.identity.installationId,
    runtimeIdentityId: plan.identity.runtimeIdentityId,
    connectionRevisionId: plan.identity.connectionRevisionId,
    allocationId: plan.identity.allocationId,
    generation: plan.identity.generation,
    operationId: plan.identity.operationId,
    controlVersion: plan.identity.controlVersion,
    purpose: plan.identity.purpose,
  };
  const ownerKey = JSON.stringify(tartAllocationOwnerTuple(owner));
  const vmName = `hitchlet-${createHash("sha256").update(ownerKey).digest("hex").slice(0, 32)}`;
  let cloneCount = 0;
  let guestApplyCount = 0;
  const readinessEvents: string[] = [];
  let afterSsh: (() => void) | undefined;
  let bootstrapRequest: TartGuestBootstrapRequest | undefined;
  let currentNetwork: TartNetworkPlan | undefined;
  let cleanupReceipt: TartNetworkCleanupReceipt | undefined;
  let cleanupReceiptOverride: TartNetworkCleanupReceipt | undefined;
  let returnedProjectDisposition: "save" | "discard" | undefined;
  let sshHostKeyMatches = true;
  let observation: TartInspection = {
    presence: "absent",
    identity: owner,
    inventoryCompleteness: "complete",
  };
  const runtime = {
    async inspect() {
      readinessEvents.push("inspect");
      if (observation.presence === "present")
        observation = {
          ...observation,
          network: {
            ...observation.network,
            observedAt: new Date(fakeNow).toISOString(),
          },
        };
      return structuredClone(observation);
    },
    async reconcile(
      request: import("@hitchlet/contracts/internal").TartReconcileRequest,
    ) {
      if (observation.presence === "absent") cloneCount += 1;
      currentNetwork = request.network;
      bootstrapRequest = request.bootstrap ?? bootstrapRequest;
      if (
        observation.presence === "present" &&
        observation.bootstrapStatus === "applied"
      )
        return structuredClone(observation);
      observation = {
        presence: "present",
        identity: request.identity,
        vmName,
        state: "running",
        resources: request.resources,
        bootstrapStatus: bootstrapRequest ? "pending" : "not_requested",
        ...(bootstrapRequest
          ? {
              bootstrapEvidenceExpiresAt:
                bootstrapRequest.networkEvidence.expiresAt,
            }
          : {}),
        network: networkObservation(
          request.identity,
          request.network,
          vmName,
          fakeNow,
        ),
        ...(cleanupReceipt ? { networkCleanupReceipt: cleanupReceipt } : {}),
        ...(forwarded && { sshLoopbackPort: 51012 }),
        ipAddress: "192.0.2.44",
      };
      return structuredClone(observation);
    },
    async bootstrapApply(
      identity: TartAllocationIdentity,
      request: TartGuestBootstrapRequest,
    ) {
      readinessEvents.push("bootstrap");
      if (bootstrapRequest) expect(request).toEqual(bootstrapRequest);
      else bootstrapRequest = request;
      if (observation.presence !== "present")
        throw new Error("expected an owned Tart VM");
      if (observation.bootstrapStatus === "applied")
        return structuredClone(observation);
      guestApplyCount += 1;
      const receipt: TartGuestBootstrapReceipt = {
        status: "applied",
        identity,
        nonce: request.nonce,
        account: request.account,
        clientPublicKeyFingerprint: request.clientPublicKeyFingerprint,
        hostPublicKey: host.publicKey,
        hostKeyFingerprint: host.fingerprint,
        networkEvidenceReference: request.networkEvidence.reference,
        networkEvidenceExpiresAt: request.networkEvidence.expiresAt,
        observedAt: new Date(fakeNow).toISOString(),
      };
      if (!currentNetwork) throw new Error("network plan unavailable");
      observation = {
        presence: "present",
        identity,
        vmName,
        state: "running",
        resources: { cpus: 2, memoryMiB: 2048 },
        bootstrapStatus: "applied",
        bootstrapEvidenceExpiresAt: request.networkEvidence.expiresAt,
        network: networkObservation(identity, currentNetwork, vmName, fakeNow),
        bootstrapReceipt: receipt,
        ...(forwarded && { sshLoopbackPort: 51012 }),
        ipAddress: "192.0.2.44",
      };
      throw new Error("synthetic lost bootstrap response");
    },
    async revokeNetwork(
      identity: TartAllocationIdentity,
      network: TartNetworkPlan,
    ) {
      if (network.contractHash !== currentNetwork?.contractHash)
        throw new Error("wrong network plan");
      cleanupReceipt =
        cleanupReceiptOverride ??
        removedNetworkReceipt(identity, network, vmName, fakeNow);
      if (observation.presence === "present")
        observation = {
          ...observation,
          network: {
            backend: "softnet",
            status: "unknown",
            identity,
            revisionId: network.revisionId,
            contractHash: network.contractHash,
            reason: "network_control_closed",
            observedAt: new Date(fakeNow).toISOString(),
          },
          networkCleanupReceipt: cleanupReceipt,
        };
      else if (
        observation.presence === "unknown" &&
        observation.reason === "owned_project_disk_remains"
      )
        observation = {
          ...observation,
          identity,
          networkCleanupReceipt: cleanupReceipt,
        };
      return structuredClone(observation);
    },
    async destroy(
      identity: TartAllocationIdentity,
      projectDisposition?: "save" | "discard",
    ) {
      returnedProjectDisposition = projectDisposition;
      observation = {
        presence: "absent",
        identity,
        inventoryCompleteness: "complete",
        ...(cleanupReceipt ? { networkCleanupReceipt: cleanupReceipt } : {}),
      };
      return structuredClone(observation);
    },
  };

  const options: TartExecutionProviderOptions = {
    resolveRuntime: async () => ({
      localRuntime,
      runtimeIdentityId: plan.identity.runtimeIdentityId,
      connectionRevisionId: plan.identity.connectionRevisionId,
      artifactDigest: plan.artifact.digest,
      template: {
        source: "local",
        name: plan.artifact.ref,
        guestOS: "linux",
        guestArch: "arm64",
        configSha256: "b".repeat(64),
      },
      runtime,
    }),
    resolveCleanupRuntime: async (cleanupPlan) => ({
      runtimeIdentityId: cleanupPlan.identity.runtimeIdentityId,
      connectionRevisionId: cleanupPlan.identity.connectionRevisionId,
      artifactDigest: cleanupPlan.artifact.digest,
      runtime: {
        inspect: (identity) => runtime.inspect(identity),
        revokeNetwork: (identity, network) =>
          runtime.revokeNetwork(identity, network),
        destroy: (identity, projectDisposition) =>
          runtime.destroy(identity, projectDisposition),
      },
    }),
    accessMaterials: {
      getOrCreate: async () => ({ ...client, secretRef: "secret:test-only" }),
      readExisting: async () => ({ ...client, secretRef: "secret:test-only" }),
    },
    now: () => fakeNow,
    ssh: {
      verify: async (input) => {
        probes.push({ host: input.host, port: input.port });
        readinessEvents.push("ssh");
        afterSsh?.();
        return {
          authenticated: true,
          username: input.username,
          hostKeyFingerprint: sshHostKeyMatches
            ? input.hostKeyFingerprint
            : `SHA256:${"f".repeat(43)}`,
          clientPublicKeyFingerprint: input.clientPublicKeyFingerprint,
          guestOS: input.guestOS,
          architecture: input.architecture,
          scratchWritable: true,
          observedScratchMiB: 640,
        };
      },
    },
  };
  const provider = new TartExecutionProvider(options);
  const mismatchedOS = {
    ...plan,
    artifact: { ...plan.artifact, guestOS: "macos" as const },
  };
  await expect(
    provider.create(mismatchedOS, {
      beforeCreate: async () => {
        throw new Error("must reject before journaling");
      },
      assertActive: async () => undefined,
      recordCreated: async () => undefined,
    }),
  ).rejects.toThrow("Resolved Tart runtime differs from the frozen plan");
  const unsupportedArch = {
    ...plan,
    artifact: { ...plan.artifact, architecture: "amd64" as const },
  };
  await expect(
    provider.create(unsupportedArch, {
      beforeCreate: async () => {
        throw new Error("must reject before journaling");
      },
      assertActive: async () => undefined,
      recordCreated: async () => undefined,
    }),
  ).rejects.toThrow("Tart supports only local isolated SSH virtual machines");
  const journalState: {
    effects: unknown[];
    resources: unknown[];
    active: number;
  } = {
    effects: [],
    resources: [],
    active: 0,
  };
  const journal: ResourceJournal = {
    async beforeCreate(effect) {
      journalState.effects.push(effect);
    },
    async assertActive() {
      journalState.active += 1;
    },
    async recordCreated(resource) {
      journalState.resources.push(resource);
    },
  };

  await provider.create(plan, journal);
  let inventory = await provider.inspect(plan);
  if (inventory.presence !== "present") throw new Error("expected present VM");
  readinessEvents.length = 0;
  await expect(provider.ready(plan, inventory.evidence)).rejects.toThrow(
    "synthetic lost bootstrap response",
  );
  expect(readinessEvents).toEqual(["inspect", "bootstrap"]);

  const ownedResources = await provider.create(plan, journal);
  expect(currentNetwork).toMatchObject({
    allowedIngressSourceCidrs: ["192.0.2.0/24"],
    accessSourceCidrs: ["192.0.2.0/24"],
    accessPorts: [22],
  });
  const persistedBootstrap = bootstrapRequest;
  const firstObservedAt =
    observation.presence === "present" ? observation.network.observedAt : "";
  fakeNow += 1_000;
  inventory = await provider.inspect(plan);
  if (inventory.presence !== "present") throw new Error("expected present VM");
  expect(
    observation.presence === "present" && observation.network.observedAt,
  ).not.toBe(firstObservedAt);
  readinessEvents.length = 0;
  const receipt = await provider.ready(plan, inventory.evidence);
  expect(readinessEvents).toEqual(["inspect", "bootstrap", "ssh", "inspect"]);
  expect(bootstrapRequest).toEqual(persistedBootstrap);

  expect(cloneCount).toBe(1);
  expect(guestApplyCount).toBe(1);
  expect(bootstrapRequest?.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(receipt.bootstrapComplete).toBe(true);
  expect(receipt.effectiveResources).toMatchObject({
    limits: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 640 },
    scratchEnforcement: "best_effort",
  });
  expect(receipt.access).toMatchObject({
    host: forwarded ? "127.0.0.1" : "192.0.2.44",
    port: forwarded ? 51012 : 22,
    username: "hitchlet",
    hostKeyFingerprint: host.fingerprint,
    clientPublicKeyFingerprint: client.fingerprint,
  });
  if (forwarded) {
    if (observation.presence !== "present")
      throw Error("expected running guest");
    const pinned = observation;
    const observedPlan: ProvisionPlan = {
      ...plan,
      executionPhase: "observe",
      deadlineMs: fakeNow + 15000,
      integritySnapshot: JSON.stringify({ receipt }),
    };
    expect(probes).toEqual([{ host: "127.0.0.1", port: 51012 }]);
    localRuntime = false;
    await expect(provider.ready(plan, inventory.evidence)).rejects.toThrow(
      "local trusted NAT runtime",
    );
    expect(await provider.inspect(observedPlan)).toMatchObject({
      presence: "unknown",
    });
    expect(probes).toHaveLength(1);
    localRuntime = true;
    afterSsh = () => {
      observation = { ...pinned, sshLoopbackPort: 51800 };
    };
    await expect(provider.ready(plan, inventory.evidence)).rejects.toThrow(
      "readiness facts changed",
    );
    afterSsh = undefined;
    sshHostKeyMatches = false;
    expect(await provider.inspect(observedPlan)).toMatchObject({
      presence: "unknown",
    });
    sshHostKeyMatches = true;
    expect(await provider.inspect(observedPlan)).toMatchObject({
      presence: "present",
      integrity: { state: "healthy" },
      accessEndpointUpdate: { host: "127.0.0.1", port: 51800 },
    });
    expect(probes.at(-1)).toEqual({ host: "127.0.0.1", port: 51800 });
    afterSsh = () => {
      observation = { ...pinned, sshLoopbackPort: 51900 };
    };
    expect(await provider.inspect(observedPlan)).toMatchObject({
      presence: "unknown",
    });
    expect(cloneCount).toBe(1);
    expect(guestApplyCount).toBe(1);
    return;
  }
  const beforeSsh = observation;
  afterSsh = () => {
    if (observation.presence !== "present")
      throw new Error("expected present VM");
    observation = { ...observation, ipAddress: "192.0.2.45" };
  };
  await expect(provider.ready(plan, inventory.evidence)).rejects.toThrow(
    "Tart VM readiness facts changed during SSH verification",
  );
  observation = beforeSsh;
  afterSsh = undefined;

  const observePlan: ProvisionPlan = {
    ...plan,
    executionPhase: "observe",
    deadlineMs: fakeNow + 15_000,
    integritySnapshot: JSON.stringify({ receipt }),
  };
  expect(await provider.inspect(observePlan)).toMatchObject({
    presence: "present",
    integrity: { state: "healthy" },
  });
  if (observation.presence !== "present")
    throw new Error("expected present VM");
  const readyObservation = observation;
  observation = { ...readyObservation, ipAddress: "192.0.2.45" };
  expect(await provider.inspect(observePlan)).toMatchObject({
    presence: "present",
    integrity: { state: "healthy" },
    accessEndpointUpdate: { host: "192.0.2.45" },
  });
  sshHostKeyMatches = false;
  expect(await provider.inspect(observePlan)).toMatchObject({
    presence: "unknown",
  });
  sshHostKeyMatches = true;
  const { ipAddress: _ipAddress, ...observationWithoutAddress } =
    readyObservation;
  observation = observationWithoutAddress;
  expect(await provider.inspect(observePlan)).toMatchObject({
    presence: "unknown",
  });
  observation = readyObservation;
  observation = { ...readyObservation, state: "stopped" };
  expect(await provider.inspect(observePlan)).toMatchObject({
    presence: "present",
    integrity: { state: "lost", reason: "TART_VM_NOT_RUNNING" },
  });
  observation = {
    ...readyObservation,
    network: {
      ...readyObservation.network,
      status: "unknown",
      reason: "network_policy_unavailable",
    },
  };
  expect(await provider.inspect(observePlan)).toMatchObject({
    presence: "unknown",
  });
  observation = readyObservation;
  if (observation.presence !== "present")
    throw new Error("expected present VM");
  const verifiedNetwork = observation.network;
  observation = {
    ...observation,
    network: {
      ...verifiedNetwork,
      readback: {
        ...verifiedNetwork.readback,
        allow: [...verifiedNetwork.readback.allow, "allow tampered rule"],
      },
    },
  };
  await expect(provider.ready(plan, inventory.evidence)).rejects.toThrow(
    "Tart network verification is stale or mismatched",
  );
  observation = { ...observation, network: verifiedNetwork };
  expect(journalState.effects).toHaveLength(1);
  expect(journalState.resources).not.toHaveLength(0);
  for (const resource of journalState.resources)
    expect(resource).toMatchObject({ id: vmName, ownership: "owned" });
  const cleanupPlan: ProvisionPlan = {
    ...plan,
    executionPhase: "cleanup",
    cleanupAuthorization: {
      cleanupOperationId: "cleanup-tart",
      createOperationId: plan.identity.operationId,
      ownerToken: "claimed-cleanup-token",
      operationVersion: 2,
    },
  };
  await expect(provider.create(cleanupPlan, journal)).rejects.toThrow(
    "Tart cleanup plans cannot create or bootstrap VMs",
  );
  await expect(provider.ready(cleanupPlan, inventory.evidence)).rejects.toThrow(
    "Tart cleanup plans cannot create or bootstrap VMs",
  );
  expect((await provider.inspect(cleanupPlan)).presence).toBe("present");
  await provider.revokeStop(cleanupPlan);
  const cleanup = await provider.destroy(cleanupPlan, ownedResources[0]!);
  expect(cleanup.networkRules).toBe("removed");

  const cleanupNetwork = tartNetworkPlanFor(cleanupPlan);
  observation = {
    presence: "present",
    identity: owner,
    vmName,
    state: "running",
    resources: { cpus: 2, memoryMiB: 2048 },
    bootstrapStatus: "applied",
    network: networkObservation(owner, cleanupNetwork, vmName, fakeNow),
    ipAddress: "192.0.2.44",
  };
  cleanupReceiptOverride = processExitedNetworkReceipt(
    owner,
    cleanupNetwork,
    vmName,
    fakeNow,
  );
  await expect(provider.revokeStop(cleanupPlan)).resolves.toBeUndefined();
  cleanupReceiptOverride = {
    ...cleanupReceiptOverride,
    identity: { ...owner, operationId: "other-cleanup-owner" },
  };
  await expect(provider.revokeStop(cleanupPlan)).rejects.toThrow(
    "Tart network cleanup receipt does not match the plan",
  );

  cleanupReceiptOverride = undefined;
  observation = {
    presence: "unknown",
    identity: owner,
    reason: "owned_project_disk_remains",
  };
  const retry: ProvisionPlan = {
    ...cleanupPlan,
    identity: {
      ...cleanupPlan.identity,
      controlVersion: cleanupPlan.identity.controlVersion + 1,
    },
    cleanupResources: ownedResources,
    projectDisk: {
      id: "c2e11510-eed7-4cf6-ac99-44894e484986",
      consumerId: "9d34650c-abb8-433b-88e3-f08973958346",
      base: {
        kind: "tart-raw",
        version: "sha256:" + "a".repeat(64),
        file: "/unused/project.img",
        volumeId: "51bd7472-518f-42de-8788-733352ce1faa",
      },
      source: "saved",
      disposition: "save",
    },
  };
  expect(await provider.inspect(retry)).toMatchObject({
    presence: "present",
    evidence: { objects: [ownedResources[0]] },
  });
  await provider.revokeStop(retry);
  expect((await provider.destroy(retry, ownedResources[0]!)).networkRules).toBe(
    "removed",
  );
  expect(returnedProjectDisposition).toBe("save");
  expect((await provider.inspect(retry)).presence).toBe("absent");
}
