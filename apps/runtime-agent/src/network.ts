import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import {
  canonicalRuntimeNetworkValue,
  type RuntimeNetworkCommand,
  type RuntimeNetworkPlan,
} from "@hitchlet/contracts/internal";
import { runtimeNetworkRulesMaterial } from "@hitchlet/runtime-client/iptables-rules";

export type RuntimeNetworkIdentity = Readonly<{
  installationId: string;
  runtimeIdentityId: string;
  agentId: string;
}>;

export function hashRuntimeNetworkValue(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalRuntimeNetworkValue(value)).digest("hex")}`;
}

export function runtimeNetworkCommandContentHash(
  command: RuntimeNetworkCommand,
): string {
  const content: Record<string, unknown> = { ...command };
  delete content.contentHash;
  return hashRuntimeNetworkValue(content);
}

export function runtimeNetworkRulesetHash(
  plan: RuntimeNetworkPlan,
  revoked = false,
): string {
  return hashRuntimeNetworkValue(runtimeNetworkRulesMaterial(plan, revoked));
}

export function assertRuntimeNetworkRulesetHash(
  plan: RuntimeNetworkPlan,
): void {
  if (runtimeNetworkRulesetHash(plan) !== plan.expectedRulesetHash)
    throw new Error("Expected ruleset hash mismatch");
}

export function assertRuntimeNetworkIpv4Policy(plan: RuntimeNetworkPlan): void {
  const values = [
    plan.networkSubnet,
    ...plan.ingressSourceCidrs,
    ...plan.egress.map((entry) => entry.cidr),
    ...plan.managementDeny.map((entry) => entry.cidr),
  ];
  for (const value of values) {
    const [address, prefix, extra] = value.split("/");
    if (
      extra !== undefined ||
      !address ||
      !isIPv4(address) ||
      (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > 32))
    ) {
      throw new Error(
        "IPv6 or malformed CIDR requires a separately verified policy backend",
      );
    }
  }
  if (!isIPv4(plan.bridgeGateway))
    throw new Error(
      "Allocation bridge gateway must be IPv4 while IPv6 is disabled",
    );
}

/** Validate command content, identity bindings, frozen ruleset hash, and IPv4-only policy in protocol order. */
export function assertRuntimeNetworkCommand(
  command: RuntimeNetworkCommand,
  identity: RuntimeNetworkIdentity,
): void {
  if (runtimeNetworkCommandContentHash(command) !== command.contentHash)
    throw new Error("Command content hash mismatch");
  const plan = command.plan;
  if (
    command.installationId !== identity.installationId ||
    plan.installationId !== identity.installationId ||
    command.runtimeIdentityId !== identity.runtimeIdentityId ||
    plan.runtimeIdentityId !== identity.runtimeIdentityId ||
    command.agentId !== identity.agentId ||
    command.operationId !== plan.operationId ||
    command.allocationId !== plan.allocationId ||
    command.generation !== plan.generation ||
    command.controlVersion !== plan.controlVersion
  ) {
    throw new Error("Command identity does not match its network plan");
  }
  assertRuntimeNetworkRulesetHash(plan);
  assertRuntimeNetworkIpv4Policy(plan);
}
