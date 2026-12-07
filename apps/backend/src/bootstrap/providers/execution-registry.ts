import type {
  ProviderExecutionPolicy,
  ProviderPlacementRequest,
} from "@hitchlet/execution-contract";
import {
  isExecutionMode,
  type ExecutionMode,
} from "@hitchlet/execution-engine";
import { hypervExecutionPolicy } from "@hitchlet/provider-hyperv";
import { portainerExecutionPolicy } from "@hitchlet/provider-portainer";
import { tartExecutionPolicy } from "@hitchlet/provider-tart";

export {
  configuredExecutionModes,
  executionDefinitions,
  executionEnabled,
  isExecutionMode,
  type ExecutionMode,
  type ExecutionSelection,
} from "@hitchlet/execution-engine";

const executionPolicies: Readonly<
  Record<ExecutionMode, ProviderExecutionPolicy>
> = {
  portainer: portainerExecutionPolicy,
  tart: tartExecutionPolicy,
  hyperv: hypervExecutionPolicy,
  simulator: {
    requiresCreateJournal: false,
    createAttemptLimit: 5,
    environmentReason: portainerExecutionPolicy.environmentReason,
  },
};

/** Registered modes and their journal policy supplied to the durable write fences. */
export const executionCreateJournalPolicy: Readonly<Record<string, boolean>> =
  Object.fromEntries(
    Object.entries(executionPolicies).map(([mode, policy]) => [
      mode,
      policy.requiresCreateJournal,
    ]),
  );

/**
 * Reads the attempt limit declared by the provisioner for a frozen operation.
 * @param mode - Execution mode loaded from the operation.
 * @returns The attempt count at which the executor inspects remaining effects.
 */
export function createAttemptLimit(mode: unknown): number | null {
  return isExecutionMode(mode) ? executionPolicies[mode].createAttemptLimit : 5;
}

/**
 * Asks the matching provider to evaluate a frozen placement request.
 * @param provider - Provider family recorded for the candidate.
 * @param request - Normalized request submitted for placement.
 * @param guestOs - Guest operating system advertised by the image.
 * @returns A rejection code or null when the candidate supports the request.
 */
export function environmentContractReason(
  provider: unknown,
  request: ProviderPlacementRequest,
  guestOs?: unknown,
): string | null {
  if (!isExecutionMode(provider) || provider === "simulator")
    return "environment_kind_unsupported";
  return executionPolicies[provider].environmentReason(request, guestOs);
}
