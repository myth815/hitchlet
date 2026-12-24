import { LeaseTiming } from "@hitchlet/leases";
import {
  ToolPackActivations,
  type AttachToolPackAtRuntime,
  type DetachToolPackAtRuntime,
  type ResolveToolPackAtRuntime,
  type ToolActivationStore,
  type ToolPackRegistry,
} from "@hitchlet/tooling";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";

/**
 * Connects tool-pack commands to the existing Lease authority and Runtime.
 * @param store - Durable package activation, replay and lease-check port.
 * @param leases - Current owner-scoped Lease facts shared with access issuance.
 * @param registry - Controller-approved package names and digests.
 * @param attach - Runtime callback that verifies the read-only attachment.
 * @param resolve - Platform-specific release frozen for the allocation.
 * @param detach - Runtime callback that verifies removal from the workload.
 * @returns The package mount use case exposed at the HTTP boundary.
 */
export function createToolPackActivations(
  store: ToolActivationStore,
  leases: LeaseAccessReadPort,
  registry: ToolPackRegistry,
  attach: AttachToolPackAtRuntime,
  resolve?: ResolveToolPackAtRuntime,
  detach?: DetachToolPackAtRuntime,
): ToolPackActivations {
  return new ToolPackActivations(
    store,
    leases,
    new LeaseTiming(),
    registry,
    attach,
    undefined,
    resolve,
    detach,
  );
}
