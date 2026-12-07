import type {
  NodeRegistrationTarget,
  RegistrationHardware,
} from "./node-registration.js";

/**
 * Normalizes the verified Provider revision used by manual Node registration.
 * @param provider - Backend family named by the verified connection.
 * @param nativeId - Native runtime namespace tied to that immutable revision.
 * @param evidence - Persisted facts obtained through the Provider adapter.
 * @returns Provider-neutral hardware facts, or null for unsupported evidence.
 */
export function registrationHardware(
  provider: NodeRegistrationTarget["provider"],
  nativeId: string,
  evidence: Readonly<Record<string, unknown>>,
): RegistrationHardware | null
{
  const unmanagedWorkloads: number =
    typeof evidence.unmanagedContainerCount === "number"
      ? evidence.unmanagedContainerCount
      : 0;
  if (provider === "portainer")
  {
    if (
      typeof evidence.os !== "string" ||
      typeof evidence.architecture !== "string"
    )
    {
        return null;
    }
    return {
      platform: evidence.os,
      architecture: evidence.architecture,
      cpuCount: Number(evidence.cpuCount),
      memoryBytes: Number(evidence.memoryBytes),
      unmanagedWorkloads,
    };
  }
  if (
    evidence.nativeRuntimeNamespaceId !== nativeId ||
    typeof evidence.hostOS !== "string" ||
    typeof evidence.hostCpuCount !== "number" ||
    typeof evidence.hostMemoryBytes !== "number"
  )
  {
      return null;
  }
  const architecture: unknown =
    provider === "tart"
      ? evidence.hostArch
      : evidence.available === true && evidence.hostArchitecture === "AMD64"
        ? "amd64"
        : null;
  if (typeof architecture !== "string")
  {
      return null;
  }
  return {
    platform: evidence.hostOS,
    architecture,
    cpuCount: evidence.hostCpuCount,
    memoryBytes: evidence.hostMemoryBytes,
    unmanagedWorkloads,
  };
}
