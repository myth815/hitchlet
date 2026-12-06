import {
  freezeStorageGrant as buildFrozenStorageGrant,
  restoreProvisionMounts as restoreMountBindings,
  type AuthorizedStorageRevision,
  type ResolvedStorageMount,
  type StorageGrantSelection,
  type StorageRequest,
} from "@hitchlet/resources/storage";
import type { ExecutionMode } from "../../execution/dispatch/execution-registry.js";

export {
  decodeProvisionMounts,
  frozenStorageBindings,
  validateProvisionMounts,
  type StorageGrantSelection,
} from "@hitchlet/resources/storage";

/**
 * Adapts the authorized storage revision from the current store to the storage planner.
 * @param request - Mount selection accepted by the acquisition workflow.
 * @param revision - Persistence record for the selected storage profile revision.
 * @param nextGrantId - Operation's source of fresh grant identities.
 * @returns Storage grant data for the reservation and its frozen contract.
 */
export function freezeStorageGrant(
  request: StorageRequest,
  revision:
    | Readonly<Record<string, string | number | bigint | null>>
    | undefined,
  nextGrantId: () => string,
): StorageGrantSelection {
  const selected: AuthorizedStorageRevision | undefined =
    revision?.current_revision_id && typeof revision.config_json === "string"
      ? {
          revisionId: String(revision.current_revision_id),
          protocol: String(revision.kind),
          configuration: readStorageConfiguration(revision.config_json),
          secretVersionRef:
            typeof revision.secret_version_ref === "string"
              ? revision.secret_version_ref
              : null,
        }
      : undefined;
  return buildFrozenStorageGrant(request, selected, nextGrantId);
}

/**
 * Decodes the stored profile revision before passing it to the storage planner.
 * @param value - Storage profile document.
 * @returns The decoded configuration.
 */
function readStorageConfiguration(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error("Invalid storage revision config");
  }
}

/**
 * Restores an allocation's bound mount facts using its frozen execution mode.
 * @param initial - Provisional bindings from the accepted grant selection.
 * @param storedBindings - JSON stored with the resolved contract.
 * @param expectedRuntime - Frozen execution mode.
 * @returns Validated bindings for replay.
 */
export function restoreProvisionMounts(
  initial: ResolvedStorageMount[],
  storedBindings: unknown,
  expectedRuntime: ExecutionMode,
): ResolvedStorageMount[] {
  return restoreMountBindings(
    initial,
    JSON.parse(String(storedBindings)) as unknown,
    expectedRuntime === "simulator",
  );
}
