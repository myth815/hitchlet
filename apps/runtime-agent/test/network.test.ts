import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalRuntimeNetworkValue,
  runtimeNetworkCommandSchema,
  type RuntimeNetworkCommand,
  type RuntimeNetworkPlan,
} from "@hitchlet/contracts/internal";
import { runtimeNetworkRulesMaterial } from "@hitchlet/runtime-client/iptables-rules";
import {
  assertRuntimeNetworkCommand,
  assertRuntimeNetworkRulesetHash,
  hashRuntimeNetworkValue,
  runtimeNetworkCommandContentHash,
  runtimeNetworkRulesetHash,
  type RuntimeNetworkIdentity,
} from "../src/network.js";

const hash = (value: unknown) =>
  `sha256:${createHash("sha256").update(canonicalRuntimeNetworkValue(value)).digest("hex")}`;

function makePlan(
  overrides: Partial<RuntimeNetworkPlan> = {},
): RuntimeNetworkPlan {
  const base = {
    installationId: "install-1",
    runtimeIdentityId: "runtime-1",
    nativeEngineId: "engine-1",
    allocationId: "allocation-1",
    generation: 1,
    operationId: "operation-1",
    controlVersion: 1,
    networkId: "network-1",
    networkName: "hl-test",
    networkSubnet: "172.30.77.0/24",
    containerIds: ["container-1"],
    bridgeInterface: "br-123456789abc",
    bridgeGateway: "172.30.77.1",
    userlandProxy: true,
    publishedPorts: [
      {
        containerId: "container-1",
        protocol: "tcp" as const,
        hostPort: 24001,
        containerPort: 22,
        hostAddress: "192.0.2.10",
      },
    ],
    grantId: "grant-1",
    networkRevisionId: "network-rev-1",
    frozenDenyRevisionId: "deny-frozen-1",
    effectiveDenyRevisionId: "deny-live-2",
    ingressSourceCidrs: ["192.0.2.0/24"],
    egress: [
      { cidr: "192.0.2.20/32", protocol: "tcp" as const, ports: [2049] },
    ],
    managementDeny: [
      { cidr: "192.0.2.30/32", protocol: "tcp" as const, ports: [443] },
    ],
  };
  const material = {
    ...base,
    ...overrides,
    expectedRulesetHash: "sha256:" + "0".repeat(64),
  };
  return {
    ...material,
    expectedRulesetHash: hash(
      runtimeNetworkRulesMaterial(material as RuntimeNetworkPlan),
    ),
  } as RuntimeNetworkPlan;
}

function command(
  kind: RuntimeNetworkCommand["kind"],
  plan: RuntimeNetworkPlan,
  overrides: Record<string, unknown> = {},
): RuntimeNetworkCommand {
  const raw = {
    kind,
    installationId: plan.installationId,
    runtimeIdentityId: plan.runtimeIdentityId,
    agentId: "agent-1",
    commandId: "command-1",
    operationId: plan.operationId,
    allocationId: plan.allocationId,
    generation: plan.generation,
    controlVersion: plan.controlVersion,
    controllerEpoch: 1,
    deadline: new Date(Date.now() + 60_000).toISOString(),
    plan,
    ...overrides,
  };
  return runtimeNetworkCommandSchema.parse({ ...raw, contentHash: hash(raw) });
}

const identity: RuntimeNetworkIdentity = {
  installationId: "install-1",
  runtimeIdentityId: "runtime-1",
  agentId: "agent-1",
};

describe("runtime network hashing", () => {
  it("hashes command content without contentHash using canonical network values", () => {
    const plan = makePlan();
    const value = command("network.ensure", plan);
    const content: Record<string, unknown> = { ...value };
    delete content.contentHash;
    expect(hash(content)).toBe(value.contentHash);
    expect(runtimeNetworkCommandContentHash(value)).toBe(value.contentHash);
    expect(hashRuntimeNetworkValue(content)).toBe(value.contentHash);
    expect(
      runtimeNetworkCommandContentHash(
        command("network.ensure", makePlan({ operationId: "operation-2" })),
      ),
    ).not.toBe(value.contentHash);
  });

  it("hashes normalized rules material and distinguishes revocation rules", () => {
    const plan = makePlan();
    expect(runtimeNetworkRulesetHash(plan)).toBe(plan.expectedRulesetHash);
    expect(runtimeNetworkRulesetHash(plan)).toBe(
      hash(runtimeNetworkRulesMaterial(plan)),
    );
    expect(runtimeNetworkRulesetHash(plan, true)).toBe(
      hash(runtimeNetworkRulesMaterial(plan, true)),
    );
    expect(runtimeNetworkRulesetHash(plan, true)).not.toBe(
      runtimeNetworkRulesetHash(plan),
    );
  });
});

describe("runtime network command validation", () => {
  it("accepts a command bound to its plan and configured runtime identity", () => {
    expect(() =>
      assertRuntimeNetworkCommand(
        command("network.ensure", makePlan()),
        identity,
      ),
    ).not.toThrow();
  });

  it("rejects content, identity, and ruleset hash mismatches", () => {
    const plan = makePlan();
    const valid = command("network.ensure", plan);
    expect(() =>
      assertRuntimeNetworkCommand(
        {
          ...valid,
          deadline: new Date(Date.now() + 90_000).toISOString(),
        } as RuntimeNetworkCommand,
        identity,
      ),
    ).toThrow("Command content hash mismatch");
    expect(() =>
      assertRuntimeNetworkCommand(
        command("network.ensure", plan, { agentId: "agent-2" }),
        identity,
      ),
    ).toThrow("Command identity does not match its network plan");
    expect(() =>
      assertRuntimeNetworkCommand(
        command("network.ensure", plan, { operationId: "operation-2" }),
        identity,
      ),
    ).toThrow("Command identity does not match its network plan");
    const mismatchedPlan = {
      ...plan,
      expectedRulesetHash: "sha256:" + "0".repeat(64),
    } as RuntimeNetworkPlan;
    expect(() => assertRuntimeNetworkRulesetHash(mismatchedPlan)).toThrow(
      "Expected ruleset hash mismatch",
    );
    expect(() =>
      assertRuntimeNetworkCommand(
        command("network.ensure", mismatchedPlan),
        identity,
      ),
    ).toThrow("Expected ruleset hash mismatch");
  });

  it.each([
    ["ingress IPv6 CIDR", { ingressSourceCidrs: ["2001:db8::/32"] }],
    [
      "egress malformed CIDR",
      {
        egress: [
          { cidr: "192.0.2.20/33", protocol: "tcp" as const, ports: [2049] },
        ],
      },
    ],
    [
      "management deny IPv6 CIDR",
      {
        managementDeny: [
          { cidr: "fd00::/8", protocol: "tcp" as const, ports: [443] },
        ],
      },
    ],
    ["malformed network subnet", { networkSubnet: "172.30.77.0/24/1" }],
  ])("rejects %s", (_label, overrides) => {
    const plan = makePlan(overrides);
    expect(() =>
      assertRuntimeNetworkCommand(command("network.ensure", plan), identity),
    ).toThrow(
      "IPv6 or malformed CIDR requires a separately verified policy backend",
    );
  });

  it("rejects a non-IPv4 bridge gateway", () => {
    const plan = makePlan({ bridgeGateway: "fd00::1" });
    expect(() =>
      assertRuntimeNetworkCommand(command("network.ensure", plan), identity),
    ).toThrow("Allocation bridge gateway must be IPv4 while IPv6 is disabled");
  });
});
