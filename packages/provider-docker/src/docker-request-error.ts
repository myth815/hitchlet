/** Fixed vocabulary only. Never persist request paths, URLs, headers or remote bodies. */
import type { DockerFailure } from "@hitchlet/contracts/internal";
export type { DockerFailure } from "@hitchlet/contracts/internal";

export class DockerRequestError extends Error {
  constructor(readonly diagnostic: DockerFailure) {
    super(`Docker ${diagnostic.stage}: ${diagnostic.category}`);
    this.name = "DockerRequestError";
  }
}

/** Native Docker health evidence for a provision attempt. */
export class DockerValidationHealthError extends DockerRequestError {
  constructor(
    diagnostic: DockerFailure,
    readonly pending: boolean,
  ) {
    super(diagnostic);
  }
}

/** The existing workload is still completing startup tool activation. */
export class DockerStartupToolsPendingError extends DockerRequestError {
  constructor(readonly runtimeUnavailable = false) {
    super({
      provider: "docker",
      stage: "readiness",
      category: runtimeUnavailable ? "transport_error" : "evidence_missing",
      containerState: "running",
    });
  }
}

export function requestStage(
  path: string,
  method = "GET",
): DockerFailure["stage"] {
  if (path.startsWith("distribution/")) return "manifest";
  if (path.startsWith("images/")) return "image_inspect";
  if (path.startsWith("containers/create")) return "container_create";
  if (/^containers\/[^/]+\/start$/.test(path)) return "container_start";
  if (method === "GET" && /^containers\/[^/]+\/json$/.test(path))
    return "container_inspect";
  if (method === "GET" && /^networks\/[^/?]+$/.test(path))
    return "network_inspect";
  return "docker_request";
}

/** Classify a remote or transport error without returning any part of its text. */
export function failureCategory(
  value: unknown,
  fallback: "http_error" | "transport_error",
): DockerFailure["category"] {
  const message =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.message
        : "";
  const cause =
    value instanceof Error &&
    value.cause &&
    typeof value.cause === "object" &&
    "code" in value.cause
      ? value.cause.code
      : undefined;
  if (
    cause === "ECONNREFUSED" ||
    /connection refused|ECONNREFUSED/i.test(message)
  )
    return "connection_refused";
  if (
    cause === "ENOTFOUND" ||
    cause === "EAI_AGAIN" ||
    /no such host|ENOTFOUND|EAI_AGAIN/i.test(message)
  )
    return "name_resolution_failed";
  if (
    cause === "ETIMEDOUT" ||
    (value instanceof Error &&
      ["TimeoutError", "AbortError"].includes(value.name)) ||
    /i\/o timeout|context deadline exceeded|ETIMEDOUT/i.test(message)
  )
    return "timeout";
  return fallback;
}

/** The caller already located an owned resource. Preserve only bounded inspect facts. */
export function assertContainerRunning(
  detail: Record<string, unknown>,
  expectedId: string,
  stage: "container_start" | "readiness",
): void {
  if (detail.Id !== expectedId)
    throw new DockerRequestError({
      provider: "docker",
      stage,
      category: "configuration_mismatch",
      reasonCode: "container_identity_mismatch",
    });
  const state =
    detail.State && typeof detail.State === "object"
      ? (detail.State as Record<string, unknown>)
      : {};
  if (state.Running === true) return;
  const status = state.Status;
  const exited = status === "exited" || status === "dead";
  const finishedAt =
    exited && typeof state.FinishedAt === "string"
      ? Date.parse(state.FinishedAt)
      : NaN;
  const knownState =
    status === "created" ||
    status === "running" ||
    status === "paused" ||
    status === "restarting" ||
    status === "removing" ||
    status === "exited" ||
    status === "dead";
  throw new DockerRequestError({
    provider: "docker",
    stage,
    category: exited ? "process_exited" : "evidence_missing",
    reasonCode: exited
      ? "container_process_exited"
      : "container_running_unverified",
    ...(knownState ? { containerState: status } : {}),
    ...(exited &&
    typeof state.ExitCode === "number" &&
    Number.isSafeInteger(state.ExitCode)
      ? { exitCode: state.ExitCode }
      : {}),
    ...(Number.isFinite(finishedAt) && finishedAt > 0
      ? { exitedAt: new Date(finishedAt).toISOString() }
      : {}),
    ...(exited && typeof state.OOMKilled === "boolean"
      ? { oomKilled: state.OOMKilled }
      : {}),
  });
}
