import type {
  ProviderExecutionPolicy,
  ProviderPlacementRequest,
} from "@hitchlet/execution-contract";
import { supportsSshVirtualMachineContract } from "@hitchlet/environments";

const guestSystems: readonly string[] = ["windows", "linux"];

const unsupportedContract: string = "hyperv_contract_unsupported";

/**
 * Reports the request forms supported by the hyperv execution adapter.
 * @param request - Frozen request prepared for placement.
 * @param guestOs - Guest operating system advertised by the image.
 * @returns The rejection code when the adapter cannot run this request.
 */
function environmentReason(
  request: ProviderPlacementRequest,
  guestOs?: unknown,
): string | null {
  if (request.kind !== "vm") return "environment_kind_unsupported";
  if (typeof guestOs === "string" && !guestSystems.includes(guestOs))
    return "guest_os_unsupported";
  if (!supportsSshVirtualMachineContract(request)) return unsupportedContract;
  return null;
}

/** The capabilities used to place and safely recover hyperv execution. */
export const hypervExecutionPolicy: ProviderExecutionPolicy = {
  requiresCreateJournal: true,
  createAttemptLimit: 5,
  environmentReason,
};
