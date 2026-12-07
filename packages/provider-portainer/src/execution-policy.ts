import type {
  ProviderExecutionPolicy,
  ProviderPlacementRequest,
} from "@hitchlet/execution-contract";

const guestSystems: readonly string[] = ["linux"];

/**
 * Reports the request forms supported by the portainer execution adapter.
 * @param request - Frozen request prepared for placement.
 * @param guestOs - Guest operating system advertised by the image.
 * @returns The rejection code when the adapter cannot run this request.
 */
function environmentReason(
  request: ProviderPlacementRequest,
  guestOs?: unknown,
): string | null {
  if (request.kind !== "container") return "environment_kind_unsupported";
  if (typeof guestOs === "string" && !guestSystems.includes(guestOs))
    return "guest_os_unsupported";
  return null;
}

/** The capabilities used to place and safely recover portainer execution. */
export const portainerExecutionPolicy: ProviderExecutionPolicy = {
  requiresCreateJournal: true,
  createAttemptLimit: null,
  environmentReason,
};
