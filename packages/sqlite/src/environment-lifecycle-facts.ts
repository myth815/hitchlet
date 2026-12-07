import {
  EnvironmentLifecycleFactsSchema,
  type EnvironmentLifecycleFacts,
} from "@hitchlet/contracts/environment-lifecycle";
import { integer, type ReadRow } from "./read-projection.js";
import { sqliteCurrentTimeMs } from "./transaction-clock.js";

/** The live cleanup claim for the current allocation intent. */
export const cleanupRunningSql = `EXISTS(SELECT 1 FROM operations cleanup
  WHERE cleanup.allocation_id=a.id AND cleanup.kind='allocation.cleanup'
    AND cleanup.generation=a.generation AND cleanup.control_version=a.control_version
    AND cleanup.state='running' AND cleanup.locked_until_ms>${sqliteCurrentTimeMs})`;

/**
 * Decodes the persisted environment facts shared by reads and execution decisions.
 * @param row - The allocation projection including the current return operation claim.
 * @returns The committed facts before domain interpretation.
 */
export function decodeEnvironmentLifecycle(
  row: ReadRow,
): EnvironmentLifecycleFacts {
  return EnvironmentLifecycleFactsSchema.parse({
    allocationId: row.id,
    generation: integer(row.generation),
    controlVersion: integer(row.control_version),
    desiredState: row.desired_state,
    observedState: row.observed_state,
    cleanupStatus: row.cleanup_status,
    drainRequested: row.release_requested_at_ms != null,
    deliveryVerified: integer(row.manifest_complete) === 1,
    cleanupRunning: integer(row.cleanup_running) === 1,
  });
}
