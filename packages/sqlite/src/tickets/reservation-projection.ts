import { EngineStorageRevisionSchema } from "@hitchlet/contracts/admin";
import { canWakeForDemand, planWakeRoutes } from "@hitchlet/maintenance";
import {
  PowerSettingsSchema,
  WolInterfacesSchema,
} from "@hitchlet/contracts/admin";
import {
  AcceptedAcquireRequestSchema,
  AcquireDecisionSchema,
} from "@hitchlet/contracts";
import { AdmissionLimitSchema } from "@hitchlet/contracts/application-errors";
import type {
  AcceptedTicketApplication,
  AcquireClosedCleanupReceiptFacts,
  AcquireClosedReceiptFacts,
  AcquireReceipt,
  DirectoryAdmissionFact,
  PlacementCandidateFacts,
  PlacementExecutionMode,
  QueuedTicketPlacement,
} from "@hitchlet/contracts/ticket-admission";
import { isRecord, type ReadRow as Row } from "../read-projection.js";

/**
 * Reads a durable original receipt whose outcome may have raced this write.
 * @param row - Receipt projection read under the consumer idempotency key.
 * @returns The original response identity or rejection code.
 */
export function projectReceipt(row: Row): AcquireReceipt {
  const response: Record<string, unknown> =
    typeof row.safe_response_json === "string"
      ? readObject(parseJson(row.safe_response_json, "acquire response"))
      : {};
  const admissionLimit = AdmissionLimitSchema.safeParse(
    response.admissionLimit,
  );
  const closed: AcquireClosedReceiptFacts | undefined =
    response.operationOutcome === "closed"
      ? projectClosedReceipt(response)
      : undefined;
  const rejection =
    response.code === "execution_restore_unavailable"
      ? AcquireDecisionSchema.parse({
          outcome: "rejected",
          requestHash: row.request_hash,
          code: response.code,
          executionReason: response.executionReason,
        })
      : undefined;
  return {
    requestHash: String(row.request_hash),
    ticketId:
      closed === undefined && typeof row.ticket_id === "string"
        ? row.ticket_id
        : null,
    ...(typeof response.code === "string"
      ? { rejectedCode: response.code }
      : {}),
    ...(admissionLimit.success ? { admissionLimit: admissionLimit.data } : {}),
    ...(rejection && "executionReason" in rejection
      ? { executionReason: rejection.executionReason }
      : {}),
    ...(closed === undefined ? {} : { closed }),
  };
}

/**
 * Decodes terminal closure facts stored under the original acquisition key.
 * @param response - Decoded safe response body of the original receipt row.
 * @returns Validated closure facts.
 */
function projectClosedReceipt(
  response: Record<string, unknown>,
): AcquireClosedReceiptFacts {
  const reason = response.reason;
  if (reason !== "withdrawn" && reason !== "history_retention")
    throw new Error("Invalid closed acquire receipt");
  const closedAtMs = response.closedAtMs;
  if (
    typeof closedAtMs !== "number" ||
    !Number.isSafeInteger(closedAtMs) ||
    closedAtMs < 0
  )
    throw new Error("Invalid closed acquire receipt");
  const ticketId = response.ticketId;
  if (ticketId !== null && typeof ticketId !== "string")
    throw new Error("Invalid closed acquire receipt");
  const cleanup =
    response.cleanup === undefined
      ? undefined
      : projectClosedCleanup(response.cleanup);
  if (
    reason === "history_retention" &&
    (ticketId === null || cleanup === undefined)
  )
    throw new Error("Invalid closed acquire receipt");
  return {
    reason,
    closedAtMs,
    ticketId,
    ...(cleanup === undefined ? {} : { cleanup }),
  };
}

/**
 * Decodes verified cleanup evidence kept when history retention pruned a Ticket.
 * @param value - Decoded cleanup facts.
 * @returns Validated cleanup facts.
 */
function projectClosedCleanup(
  value: unknown,
): AcquireClosedCleanupReceiptFacts {
  const cleanup: Record<string, unknown> = readObject(value);
  const releasedAtMs = cleanup.releasedAtMs;
  if (
    typeof releasedAtMs !== "number" ||
    !Number.isSafeInteger(releasedAtMs) ||
    releasedAtMs < 0
  )
    throw new Error("Invalid closed acquire cleanup");
  const cleanupStatus = cleanup.cleanupStatus;
  if (cleanupStatus !== "complete" && cleanupStatus !== "not_needed")
    throw new Error("Invalid closed acquire cleanup");
  const terminalReason = cleanup.terminalReason;
  if (terminalReason !== null && typeof terminalReason !== "string")
    throw new Error("Invalid closed acquire cleanup");
  const allocationIds = readStringArray(
    cleanup.allocationIds,
    "closed acquire cleanup",
  );
  const operationIds = readStringArray(
    cleanup.operationIds,
    "closed acquire cleanup",
  );
  return {
    releasedAtMs,
    cleanupStatus,
    terminalReason,
    allocationIds,
    operationIds,
  };
}

/**
 * Validates an identifier list stored in cleanup evidence.
 * @param value - Decoded JSON value.
 * @param label - Business field used in an invalid data diagnostic.
 * @returns The validated identifiers.
 */
function readStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error(`Invalid ${label}`);
  return value as string[];
}

/**
 * Projects scope facts available to an authorized image.
 * @param row - Authorized directory entry.
 * @returns Identifiers and architecture used to freeze accepted placement.
 */
export function projectDirectoryEntry(row: Row): DirectoryAdmissionFact {
  return {
    nodeArchitecture: String(row.node_architecture),
    ...(Number(row.container_group) === 1 ? { containerGroup: true } : {}),
    ...(typeof row.engine_storage_json === "string"
      ? {
          engineStorage: EngineStorageRevisionSchema.parse(
            JSON.parse(row.engine_storage_json),
          ),
        }
      : {}),
    nodeId: String(row.id),
    machineId: String(row.machine_id),
    siteId: String(row.site_id),
    provider: String(row.backend_kind),
    architecture: String(row.architecture),
  };
}

/**
 * Decodes a saved JSON column before shape-specific projection.
 * @param value - SQLite column value.
 * @param label - Business field used in an invalid data diagnostic.
 * @returns The decoded value.
 */
export function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") throw new Error(`Invalid ${label}`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`Invalid ${label}`);
  }
}

/**
 * Reads a named object from decoded data.
 * @param value - Decoded JSON value.
 * @returns Its fields.
 */
export function readObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Expected a JSON object");
  return value;
}

/**
 * Encodes accepted and frozen data with the original deterministic key order.
 * @param value - JSON-compatible data to persist.
 * @returns The canonical JSON string.
 */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isRecord(value)) {
    const fields: string[] = [];
    for (const key of Object.keys(value).sort()) {
      fields.push(`${JSON.stringify(key)}:${stable(value[key])}`);
    }
    return `{${fields.join(",")}}`;
  }
  const result: string | undefined = JSON.stringify(value);
  if (result === undefined) throw new Error("Value is not JSON serializable");
  return result;
}

/**
 * Projects a queue entry and decodes its frozen request only when visited.
 * @param row - Current queued Ticket and original acceptance fields.
 * @returns The versioned Ticket with request data from the same observed row.
 */
export function projectQueuedPlacement(row: Row): QueuedTicketPlacement {
  let contract: AcceptedTicketApplication | undefined;
  let frozenSelection: Record<string, unknown> | undefined;
  return {
    ticketId: String(row.id),
    queueDeadlineMs: Number(row.queue_deadline_ms),
    hasAssessment(assessment) {
      const saved =
        typeof row.scheduling_reason_json === "string"
          ? parseJson(row.scheduling_reason_json, "scheduling assessment")
          : null;
      if (!isRecord(saved) || !Number.isSafeInteger(saved.checkedAtMs))
        return false;
      const codes = saved.reasonCodes;
      return (
        saved.availability === assessment.availability &&
        saved.matchingNodeCount === assessment.matchingNodeCount &&
        Array.isArray(codes) &&
        codes.length === assessment.reasonCodes.length &&
        codes.every((code, index) => code === assessment.reasonCodes[index])
      );
    },
    consumerId: String(row.consumer_id),
    version: Number(row.version),
    get contract(): AcceptedTicketApplication {
      return (contract ??= AcceptedAcquireRequestSchema.parse(
        parseJson(row.request_json, "accepted request"),
      ));
    },
    get frozenSelection(): Record<string, unknown> {
      return (frozenSelection ??= readObject(
        parseJson(row.accepted_contract_json, "frozen profile selection"),
      ));
    },
    imageVersionId: String(row.image_version_id),
    networkRevisionId: String(row.network_profile_revision_id),
  };
}

/**
 * Projects provider, artifact and power evidence from one observed candidate.
 * @param row - Current joined inventory and authorization columns.
 * @returns The versioned candidate with evidence decoded only when assessed.
 */
export function projectCandidate(row: Row): PlacementCandidateFacts {
  const energy = readObject(
    parseJson(row.energy_settings_json, "energy settings"),
  );
  const policy = PowerSettingsSchema.parse(energy);
  const interfaces = row.wol_interfaces
    ? WolInterfacesSchema.parse(
        parseJson(row.wol_interfaces, "wake interfaces"),
      )
    : [];
  return {
    nodeId: String(row.node_id),
    nodeVersion: Number(row.node_version),
    machineId: String(row.machine_id),
    machineVersion: Number(row.machine_version),
    runtimeIdentityId: String(row.runtime_identity_id),
    connectionRevisionId:
      typeof row.connection_revision_id === "string"
        ? row.connection_revision_id
        : null,
    provider: String(row.backend_kind),
    poolId: String(row.pool_id),
    poolVersion: Number(row.pool_version),
    get capabilities(): Record<string, unknown> {
      return readObject(parseJson(row.capabilities_json, "node capabilities"));
    },
    get labels(): Record<string, unknown> {
      return readObject(parseJson(row.machine_labels, "machine labels"));
    },
    get executionMode(): PlacementExecutionMode {
      return readExecutionMode(row.config_json);
    },
    get startupToolSession(): boolean {
      const config = readObject(
        parseJson(row.config_json, "execution configuration"),
      );
      return (
        isRecord(config.runtimeProfile) &&
        isRecord(config.runtimeProfile.toolSession)
      );
    },
    executionConfigurationFence: String(row.config_json),
    imageCached: Number(row.image_cached) === 1,
    artifact:
      row.artifact_id === null
        ? null
        : {
            id: String(row.artifact_id),
            architecture: String(row.architecture),
            guestOs: String(row.guest_os),
            get requirements(): Record<string, unknown> {
              return readObject(
                parseJson(row.requirements_json, "artifact requirements"),
              );
            },
            minimum: {
              cpuMillis: Number(row.minimum_cpu_millis),
              memoryMiB: Number(row.minimum_memory_mib),
              scratchMiB: Number(row.minimum_scratch_mib),
            },
            get accessRecipe(): Record<string, unknown> {
              return readObject(
                parseJson(row.access_recipe_json, "artifact access recipe"),
              );
            },
          },
    power: {
      standby: Number(row.standby) === 1,
      wakeForDemand: canWakeForDemand(
        typeof row.power_stop_reason === "string"
          ? row.power_stop_reason
          : null,
        String(row.power_lifecycle),
        policy,
        String(row.machine_admission),
        planWakeRoutes(policy.wol, interfaces).routes,
      ),
    },
  };
}

/**
 * Reads the configured execution mode.
 * @param value - Current runtime configuration JSON.
 * @returns An installed mode or unconfigured for invalid configuration.
 */
function readExecutionMode(value: unknown): PlacementExecutionMode {
  if (typeof value !== "string") return "unconfigured";
  try {
    const config: unknown = JSON.parse(value);
    if (!isRecord(config)) return "unconfigured";
    const mode: unknown = config.executionMode;
    if (
      mode === "simulator" ||
      mode === "docker" ||
      mode === "tart" ||
      mode === "hyperv"
    )
      return mode;
  } catch {
    // An invalid Node configuration never enables Simulator.
  }
  return "unconfigured";
}

/**
 * Reads a quota limit with the existing minimum and safe integer check.
 * @param value - Limit decoded from the consumer quota.
 * @param label - Limit named in an invalid quota diagnostic.
 * @param minimum - Existing inclusive minimum for this quota.
 * @returns The validated integer.
 */
export function validateQuotaInteger(
  value: unknown,
  label: string,
  minimum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  )
    throw new Error(`Invalid consumer quota ${label}`);
  return value;
}
