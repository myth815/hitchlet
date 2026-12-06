import {
  decodeProvisionNetwork as decodeNetworkPlan,
  freezeNetworkGrant as buildFrozenNetworkGrant,
  UnsupportedNetworkDestinationError,
  type FrozenNetworkGrant,
  type NetworkGrantInput,
  type ProvisionNetwork,
} from "@hitchlet/resources/network";
import { ApplicationError } from "../../common/application-error.js";
import type { ExecutionMode } from "../../execution/dispatch/execution-registry.js";
import { json } from "../../persistence/read-projection.js";

type StoredNetworkGrant = Omit<NetworkGrantInput, "policy" | "denyRules"> &
  Readonly<{ policyJson: unknown; denyRulesJson: unknown }>;

/**
 * Freezes the authorized network profile and translates unsupported policy to the acquisition error.
 * @param input - Revision data selected by the acquisition workflow.
 * @returns The network grant stored with the accepted request.
 */
export function freezeNetworkGrant(
  input: StoredNetworkGrant,
): FrozenNetworkGrant {
  const { policyJson, denyRulesJson, ...selection }: StoredNetworkGrant = input;
  if (typeof policyJson !== "string") throw new Error("Invalid network policy");
  let policy: unknown;
  try {
    policy = JSON.parse(policyJson) as unknown;
  } catch {
    throw new Error("Invalid network policy");
  }
  try {
    return buildFrozenNetworkGrant({
      ...selection,
      policy,
      // Unfiltered modes may ignore an old deny profile, as they did before.
      denyRules: json(denyRulesJson),
    });
  } catch (error: unknown) {
    if (error instanceof UnsupportedNetworkDestinationError) {
      throw new ApplicationError("environment_unsupported");
    }
    throw error;
  }
}

/**
 * Restores the selected policy for the runtime recorded in the provision operation.
 * @param network - Network data from the accepted provision selection.
 * @param executionMode - Execution mode frozen on the allocation.
 * @returns The validated network plan for the chosen provider.
 */
export function decodeProvisionNetwork(
  network: Readonly<Record<string, unknown>>,
  executionMode: ExecutionMode,
): ProvisionNetwork {
  return decodeNetworkPlan(
    network,
    executionMode === "hyperv" ? "hyperv_nat" : undefined,
  );
}
