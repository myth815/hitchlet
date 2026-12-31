import { expect, it, vi } from "vitest";
import type { NetworkAdmission } from "@hitchlet/contracts/ticket-admission";
import { tartReconcileRequestSchema } from "@hitchlet/contracts/internal";
import { FrozenProvisionPlanner } from "@hitchlet/execution-engine";
import type {
  ClaimedOperation,
  FrozenProvisionInputs,
} from "@hitchlet/execution-contract";
import {
  TartExecutionProvider,
  tartNetworkPlanFor,
} from "@hitchlet/provider-tart";
import {
  freezeNetworkGrant,
  decodeProvisionNetwork,
  type FrozenNetworkGrant,
} from "@hitchlet/resources/network";

const id = "d0000000-0000-4000-8000-000000000001";
const nodeId = "d0000000-0000-4000-8000-000000000002";
const fingerprint = "a".repeat(64);
const network: NetworkAdmission = {
  networkId: id,
  ownerId: id,
  access: { gatewayId: id, groupId: "project-access" },
  nodeIds: [nodeId],
  guestNodeIds: [nodeId],
  exits: { east: { fingerprint, nodeIds: [nodeId] } },
};
const profile = {
  tartMode: "isolated",
  allowedEgress: [],
  allowedIngressSourceCidrs: ["192.0.2.0/24"],
  ipv6: "disabled",
};
function grant(policy: unknown, managedNetwork = network) {
  return freezeNetworkGrant({
    kind: "vm",
    networkRevisionId: id,
    denyRevisionId: "deny",
    denyRules: [],
    policy,
    managedNetwork,
    nextGrantId: () => "g",
  });
}
const claim: ClaimedOperation = {
  id: "original",
  allocationId: "owned",
  nodeId,
  kind: "allocation.provision",
  purpose: "tenant",
  ticketId: id,
  validationId: null,
  version: 3,
  generation: 1,
  controlVersion: 1,
  allocationControlVersion: 1,
  desiredState: "present",
  deadlineMs: 10000,
  attemptCount: 1,
  resolvedContractId: null,
  connectionRevisionId: "revision",
  imageArtifactId: "artifact",
  ownerToken: "fixture-owner",
  intent: { executionMode: "tart" },
  result: {},
};
const amounts = { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 0 };
async function resolve(
  grant: FrozenNetworkGrant,
  {
    project = id,
    expected = grant.tartProject?.exit?.fingerprint,
    operationNode = nodeId,
    allowedNode = nodeId,
  }: {
    project?: string;
    expected?: string;
    operationNode?: string;
    allowedNode?: string;
  } = {},
) {
  const inputs: FrozenProvisionInputs = {
    nodeId,
    nodeVersion: 1,
    subjectVersion: 1,
    runtimeIdentityId: "runtime",
    resolvedContractId: null,
    artifactRef: "local",
    artifactDigest: "sha256:" + "a".repeat(64),
    guestOs: "linux",
    architecture: "arm64",
    runtimeConfig: { executionMode: "tart" },
    requirements: {
      bootstrap: {
        mechanism: "tart-guest-bootstrap-v1",
        contractVersion: "1",
        identityReset: true,
      },
    },
    access: {
      allowedSourceCidrs: ["192.0.2.4/32"],
      discovery: "guest_ipv4",
      readiness: "authenticated_ssh",
    },
    acceptance: {
      selectionHash: "accepted",
      network: grant,
      exitFingerprint: expected,
      storage: [],
    },
    request: {
      image: { versionId: id },
      resources: {
        request: amounts,
        limit: amounts,
        isolation: "virtual_machine",
        scratchEnforcement: "best_effort",
        accelerators: [],
      },
      kind: "vm",
      guestOs: "linux",
      allowedProviders: ["tart"],
      allowedNodeIds: [allowedNode],
      allowedArchitectures: ["arm64"],
      locality: "local_only",
      siteIds: ["local"],
      requiredCapabilities: [],
      requiredLabels: {},
      access: { protocol: "ssh" },
      storage: [],
      networkProfileId: id,
      managedNetwork: { networkId: project },
      lease: {
        requestedSeconds: 60,
        maximumLifetimeSeconds: 120,
        queueTimeoutSeconds: 60,
        provisioningTimeoutSeconds: 60,
        expiryPolicyId: id,
        maximumTtlSeconds: 120,
      },
      labels: {},
    },
  };
  const planner = new FrozenProvisionPlanner(
    {
      provisionInputs: async () => inputs,
      resolvedContract: vi.fn(),
      bindResolvedContract: vi.fn(),
    },
    "installation",
    () => 100,
    undefined,
  );
  return planner.resolve({ ...claim, nodeId: operationNode }, claim.id);
}

it("preserves private project and exit authority without opening a native WAN path or starting an unsupported VM", async () => {
  const pure = await resolve(grant(profile));
  const designated = await resolve(grant({ ...profile, exit: "east" }));
  const purePlan = tartNetworkPlanFor(pure);
  const routed = tartNetworkPlanFor(designated);
  expect(purePlan).toMatchObject({
    tartProject: { networkId: id, access: network.access, nodeIds: [nodeId] },
    allowedEgress: [],
  });
  expect(routed).toMatchObject({
    tartProject: { exit: { name: "east", fingerprint } },
    allowedEgress: [],
    accessPorts: [22],
  });
  expect(routed.contractHash).not.toBe(purePlan.contractHash);
  expect(designated.resolved.contractHash).not.toBe(pure.resolved.contractHash);
  const req = {
    identity: pure.identity,
    resources: { cpus: 2, memoryMiB: 4096 },
    template: {
      source: "local",
      name: "local",
      guestOS: "linux",
      guestArch: "arm64",
      configSha256: "a".repeat(64),
    },
  };
  const runtime = vi.fn();
  const provider = new TartExecutionProvider({
    resolveRuntime: runtime,
    resolveCleanupRuntime: runtime,
    accessMaterials: { getOrCreate: runtime, readExisting: runtime },
    ssh: { verify: runtime },
  });
  const journal = {
    assertActive: vi.fn(),
    beforeCreate: vi.fn(),
    recordCreated: vi.fn(),
  };
  for (const plan of [pure, designated]) {
    await expect(provider.create(plan, journal)).rejects.toThrow(
      "isolated project transport",
    );
    await expect(
      provider.ready(plan, {
        completeness: "complete",
        identity: plan.identity,
        runtime: plan.identity,
        objects: [],
      }),
    ).rejects.toThrow("isolated project transport");
    expect(() =>
      tartReconcileRequestSchema.parse({
        ...req,
        network: tartNetworkPlanFor(plan),
      }),
    ).toThrow("isolated project transport");
  }
  expect(runtime).not.toHaveBeenCalled();
  expect(journal.beforeCreate).not.toHaveBeenCalled();
  const { tartProject, ...ordinary } = pure.resolved.network;
  const ordinaryPlan = {
    ...pure,
    resolved: { ...pure.resolved, network: ordinary },
  };
  expect(
    tartReconcileRequestSchema.safeParse({
      ...req,
      network: tartNetworkPlanFor(ordinaryPlan),
    }).success,
  ).toBe(true);
  expect(() =>
    tartNetworkPlanFor({
      ...pure,
      resolved: { ...pure.resolved, network: { ...ordinary, exit: "east" } },
    }),
  ).toThrow("no isolated project grant");
});
it("rejects a missing or changed scope on freeze and replay", async () => {
  const policy = { ...profile, exit: "east" };
  const frozen = grant(policy);
  const alternate = await resolve(
    grant(policy, {
      ...network,
      exits: { east: { fingerprint: "b".repeat(64), nodeIds: [nodeId] } },
    }),
  );
  expect(tartNetworkPlanFor(alternate).contractHash).not.toBe(
    tartNetworkPlanFor(await resolve(frozen)).contractHash,
  );
  expect(() => grant({ ...policy, exit: "west" })).toThrow();
  expect(() => grant({ ...policy, tartMode: "trusted_nat" })).toThrow();
  expect(() => grant({ ...policy, ipv6: "verified_equivalent" })).toThrow();
  expect(() => grant({ ...policy, allowedIngressSourceCidrs: [] })).toThrow();
  expect(() =>
    grant(policy, {
      ...network,
      create: { lifetime: "persistent", name: "existing-owner" },
    }),
  ).toThrow();
  expect(() =>
    grant({
      ...policy,
      allowedEgress: [{ cidr: "0.0.0.0/0", protocol: "udp", ports: [53] }],
    }),
  ).toThrow();
  expect(() =>
    grant(policy, {
      ...network,
      exits: { east: { fingerprint, nodeIds: [id] } },
    }),
  ).toThrow();
  expect(() => grant(policy, { ...network, guestNodeIds: [] })).toThrow();
  expect(() => decodeProvisionNetwork({ ...frozen, exit: "west" })).toThrow();
  expect(() => decodeProvisionNetwork(frozen, "hyperv_nat")).toThrow();
  await expect(resolve(frozen, { expected: "b".repeat(64) })).rejects.toThrow(
    "original placement",
  );
  for (const changed of [
    { project: nodeId },
    { operationNode: id },
    { allowedNode: id },
  ]) {
    await expect(resolve(frozen, changed)).rejects.toThrow(
      "original placement",
    );
  }
  await expect(
    resolve({
      ...frozen,
      tartProject: { ...frozen.tartProject!, nodeIds: [id] },
    }),
  ).rejects.toThrow("original placement");
});
