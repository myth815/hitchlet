import type {
  ProviderExecutionPolicy,
  ProviderPlacementRequest,
} from "@hitchlet/execution-contract";
import {
  supportsSshVirtualMachineContract,
  type HyperVUbuntuCandidate,
} from "@hitchlet/environments";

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
  createAttemptLimit: null,
  environmentReason,
};

/**
 * Checks the platform-owned guest image supported by the native Hyper-V runtime.
 * @param artifact - Catalog metadata and decoded bootstrap requirements.
 * @returns Whether the artifact is the supported Ubuntu infrastructure image.
 */
export function supportsHyperVUbuntuBaseArtifact(
  artifact: Pick<
    HyperVUbuntuCandidate,
    "environmentKind" | "guestOs" | "architecture" | "requirements"
  >,
): boolean {
  const requirements: unknown = artifact.requirements;
  if (
    artifact.environmentKind !== "vm" ||
    artifact.guestOs !== "linux" ||
    artifact.architecture !== "amd64" ||
    typeof requirements !== "object" ||
    requirements === null ||
    !("bootstrap" in requirements)
  )
    return false;
  const bootstrap: unknown = requirements.bootstrap;
  return (
    typeof bootstrap === "object" &&
    bootstrap !== null &&
    "mechanism" in bootstrap &&
    bootstrap.mechanism === "hyperv-platform-ubuntu-v1"
  );
}
