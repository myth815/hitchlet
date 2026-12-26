import type { DirectDockerEvidence } from "@hitchlet/contracts/admin";
import { DockerRequestError, failureCategory } from "./docker-request-error.js";
import type { DockerEngineTransport } from "./docker-transport.js";
/**
 * Reads the enrolled Docker daemon's current evidence directly.
 * @param transport - Authenticated connection to the native Engine.
 * @param expectedEngineId - Identity measured at the local socket during installation, when known.
 * @returns The native identity, version, platform and capacity.
 */
export async function probeDirectDocker(
  transport: DockerEngineTransport,
  expectedEngineId?: string,
  channel: DirectDockerEvidence["transport"] = "ssh",
): Promise<DirectDockerEvidence> {
  const [info, version, containers] = await Promise.all(
    ["info", "version", "containers/json?all=true"].map(
      async (path: string): Promise<unknown> => {
        let response: Response;
        try {
          response = await transport.send({
            method: "GET",
            path,
            timeoutMs: 10_000,
          });
        } catch (error) {
          throw new DockerRequestError({
            provider: "docker",
            stage: "node_probe",
            category: failureCategory(error, "transport_error"),
          });
        }
        if (!response.ok) {
          await response.body?.cancel().catch((): void => undefined);
          throw new DockerRequestError({
            provider: "docker",
            stage: "node_probe",
            category: "http_error",
            statusCode: response.status,
          });
        }
        try {
          return await response.json();
        } catch {
          throw new DockerRequestError({
            provider: "docker",
            stage: "node_probe",
            category: "invalid_response",
            statusCode: response.status,
          });
        }
      },
    ),
  );
  const evidence: Omit<DirectDockerEvidence, "transport"> = dockerEvidence(
    info,
    version,
    containers,
  );
  if (
    expectedEngineId !== undefined &&
    evidence.engineId !== expectedEngineId
  ) {
    throw new Error("Direct Docker connection reached a different Engine");
  }
  return { ...evidence, transport: channel };
}

/**
 * Interprets native Docker facts from its native API.
 * @param info - Docker info response.
 * @param version - Docker version response.
 * @param containers - Complete Docker container inventory.
 * @returns Verified structural facts about one Docker daemon.
 */
function dockerEvidence(
  info: unknown,
  version: unknown,
  containers: unknown,
): Omit<DirectDockerEvidence, "transport"> {
  const i = record(info),
    v = record(version);
  const distribution = [i.OperatingSystem, record(v.Platform).Name].find(
    (value): value is "Colima" | "Docker Desktop" =>
      value === "Colima" || value === "Docker Desktop",
  );
  const engineId = nonempty(i.ID),
    dockerVersion = nonempty(v.Version),
    apiVersion = nonempty(v.ApiVersion),
    minimumApiVersion = nonempty(v.MinAPIVersion),
    os = nonempty(i.OSType);
  const infoArchitecture = normalizeArchitecture(nonempty(i.Architecture));
  const versionArchitecture = normalizeArchitecture(nonempty(v.Arch));
  const architecture =
    infoArchitecture &&
    versionArchitecture &&
    infoArchitecture === versionArchitecture
      ? versionArchitecture
      : null;
  if (
    !engineId ||
    !dockerVersion ||
    !apiVersion ||
    !minimumApiVersion ||
    !os ||
    !architecture ||
    typeof i.NCPU !== "number" ||
    !Number.isSafeInteger(i.NCPU) ||
    i.NCPU <= 0 ||
    typeof i.MemTotal !== "number" ||
    !Number.isSafeInteger(i.MemTotal) ||
    i.MemTotal <= 0 ||
    !Array.isArray(containers)
  )
    throw new Error(
      "Docker Engine returned incomplete Engine identity/version/capacity/inventory evidence",
    );
  const inventory = containers.map(record);
  if (
    inventory.some(
      (item) =>
        typeof item.Id !== "string" ||
        (item.Labels !== null && typeof item.Labels !== "object"),
    )
  )
    throw new Error("Docker Engine returned an incomplete container inventory");
  // No resource is recognized as owned from a label namespace alone. Until an
  // ownership manifest is independently reconciled, every observed object is
  // conservatively unverified and must be treated as unmanaged work.
  const storageRoot = nonempty(i.DockerRootDir);
  return {
    engineId,
    ...(storageRoot ? { storageRoot } : {}),
    dockerVersion,
    ...(distribution ? { distribution } : {}),
    apiVersion,
    minimumApiVersion,
    os,
    architecture,
    cpuCount: i.NCPU,
    memoryBytes: i.MemTotal,
    containerCount: inventory.length,
    unmanagedContainerCount: inventory.length,
  };
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function nonempty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function normalizeArchitecture(value: string | null): "amd64" | "arm64" | null {
  if (value === "amd64" || value === "x86_64" || value === "x86-64")
    return "amd64";
  if (value === "arm64" || value === "aarch64") return "arm64";
  return null;
}
