/** Capacity facts accepted when a Portainer Engine backs a Hyper-V Ubuntu child node. */
export interface HyperVUbuntuDockerCapacity {
  /** Number of logical CPUs in the attested Docker Engine. */
  readonly cpuCount: number;
  /** Total memory bytes in the attested Docker Engine. */
  readonly memoryBytes: number;
}

/**
 * Interprets the persisted Portainer evidence for the supported Hyper-V guest Engine.
 * @param evidence - JSON evidence captured from the verified Portainer connection.
 * @returns Capacity facts only for a Linux amd64 Engine with valid integer resources.
 */
export function hyperVUbuntuDockerCapacity(
  evidence: unknown,
): HyperVUbuntuDockerCapacity | null {
  if (!isRecord(evidence)) {
    return null;
  }
  const facts: Record<string, unknown> = evidence;
  if (
    facts.os !== "linux" ||
    facts.architecture !== "amd64" ||
    typeof facts.cpuCount !== "number" ||
    !Number.isSafeInteger(facts.cpuCount) ||
    typeof facts.memoryBytes !== "number" ||
    !Number.isSafeInteger(facts.memoryBytes)
  ) {
    return null;
  }
  return { cpuCount: facts.cpuCount, memoryBytes: facts.memoryBytes };
}

/**
 * Narrows JSON input to a plain record before reading provider evidence.
 * @param value - Untrusted JSON value.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
