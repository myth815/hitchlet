import { LeaseTiming } from "@hitchlet/leases";
import {
  ToolPackActivations,
  type AttachToolPackAtRuntime,
  type ToolPackRegistry,
} from "@hitchlet/tooling";
import { SQLiteToolActivationStore } from "@hitchlet/sqlite/tooling";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { Storage } from "@hitchlet/sqlite";

/**
 * Connects tool-pack commands to the existing Lease authority and Runtime.
 * @param storage - Controller database holding package mount and replay records.
 * @param leases - Current owner-scoped Lease facts shared with access issuance.
 * @param registry - Controller-approved package names and digests.
 * @param attach - Runtime callback that verifies the read-only attachment.
 * @returns The package mount use case exposed at the HTTP boundary.
 */
export function createToolPackActivations(
  storage: Storage,
  leases: LeaseAccessReadPort,
  registry: ToolPackRegistry,
  attach: AttachToolPackAtRuntime,
): ToolPackActivations {
  return new ToolPackActivations(
    new SQLiteToolActivationStore(storage),
    leases,
    new LeaseTiming(),
    registry,
    attach,
  );
}
