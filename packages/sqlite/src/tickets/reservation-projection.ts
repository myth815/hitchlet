import { canWakeForDemand, planWakeRoutes } from "@hitchlet/maintenance";
import {
  PowerSettingsSchema,
  WolInterfacesSchema,
} from "@hitchlet/contracts/admin";
import { AcceptedAcquireRequestSchema } from "@hitchlet/contracts";
import type {
  AcceptedTicketApplication,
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
  return {
    requestHash: String(row.request_hash),
    ticketId: typeof row.ticket_id === "string" ? row.ticket_id : null,
    ...(typeof response.code === "string"
      ? { rejectedCode: response.code }
      : {}),
  };
}

/**
 * Projects scope facts available to an authorized image.
 * @param row - Authorized directory entry.
 * @returns Identifiers and architecture used to freeze accepted placement.
 */
export function projectDirectoryEntry(row: Row): DirectoryAdmissionFact {
  return {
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
    executionConfigurationFence: String(row.config_json),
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
