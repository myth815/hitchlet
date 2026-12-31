import {
  CheckoutDiskSetSchema,
  RestoreExecutionModeSchema,
} from "@hitchlet/contracts";
import {
  CheckoutOperationFenceSchema,
  RegistryClosureProofSchema,
} from "@hitchlet/contracts/internal";
import type {
  BoundProvisionContract,
  ClaimedOperation,
  FrozenProvisionInputs,
  JournaledResource,
  ProvisionAttemptFacts,
} from "@hitchlet/execution-contract";

type Row = Record<string, string | number | bigint | null>;

/**
 * Decodes required identifiers from SQLite.
 * @param value - Value returned by the query.
 * @returns A nonempty identifier or reference.
 */
export function storedString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error("Persisted string field is missing");
  return value;
}

/**
 * Decodes a nullable text column.
 * @param value - Value returned by the query.
 * @returns The text when present.
 */
export function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Decodes a stored structured document.
 * @param value - Value encoded in JSON.
 * @returns The object represented by the stored value.
 */
function document(value: unknown): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(storedString(value));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Invalid persisted contract");
  return parsed as Record<string, unknown>;
}

/**
 * Decodes a claim with allocation and version facts from the same query.
 * @param row - Claimed operation joined to its allocation.
 * @returns The claimed operation context when its allocation still exists.
 */
export function decodeClaim(row: Row): ClaimedOperation | undefined {
  if (typeof row.allocation_id !== "string" || typeof row.node_id !== "string")
    return undefined;
  return {
    id: storedString(row.id),
    allocationId: row.allocation_id,
    nodeId: row.node_id,
    kind: storedString(row.kind),
    purpose: textOrNull(row.purpose),
    ticketId: textOrNull(row.ticket_id),
    validationId: textOrNull(row.image_validation_id),
    version: Number(row.version),
    generation: Number(row.generation),
    controlVersion: Number(row.control_version),
    allocationControlVersion: Number(row.allocation_control_version),
    desiredState: textOrNull(row.desired_state),
    deadlineMs: row.deadline_ms === null ? null : Number(row.deadline_ms),
    attemptCount: Number(row.attempt_count),
    resolvedContractId: textOrNull(row.resolved_provision_contract_id),
    connectionRevisionId: textOrNull(row.connection_revision_id),
    imageArtifactId: textOrNull(row.image_artifact_id),
    ownerToken: textOrNull(row.owner_token),
    intent: document(row.return_intent_json ?? row.intent_json),
    result: document(row.result_json ?? "{}"),
  };
}

/**
 * Decodes the immutable request, artifact and original placement of a provision.
 * @param row - Allocation with its accepted request and selected artifact.
 * @returns The data required to build the provision plan.
 */
export function decodeProvisionInputs(row: Row): FrozenProvisionInputs {
  if (
    typeof row.request_json !== "string" ||
    typeof row.accepted_contract_json !== "string" ||
    typeof row.node_id !== "string" ||
    typeof row.runtime_identity_id !== "string" ||
    typeof row.artifact_ref !== "string" ||
    typeof row.content_digest !== "string"
  )
    throw new Error("Persisted provision inputs are incomplete");
  return {
    request: JSON.parse(row.request_json) as unknown,
    acceptance: document(row.accepted_contract_json),
    ...(typeof row.checkout_binding_json === "string"
      ? { checkout: decodeCheckout(row.checkout_binding_json) }
      : {}),
    ...(row.workspace_disposition === "save" ||
    row.workspace_disposition === "discard"
      ? { workspaceDisposition: row.workspace_disposition }
      : {}),
    runtimeConfig:
      typeof row.frozen_config_json === "string"
        ? document(row.frozen_config_json)
        : {},
    nodeId: row.node_id,
    nodeVersion: Number(row.node_version),
    subjectVersion:
      row.subject_version === null ? null : Number(row.subject_version),
    runtimeIdentityId: row.runtime_identity_id,
    artifactRef: row.artifact_ref,
    artifactDigest: row.content_digest,
    guestOs: textOrNull(row.guest_os),
    architecture: textOrNull(row.architecture),
    requirements: document(row.requirements_json),
    access: document(row.access_recipe_json),
    resolvedContractId: textOrNull(row.resolved_provision_contract_id),
  };
}

/**
 * Decodes the tracked create attempt used during cleanup recovery.
 * @param row - Original provision operation.
 * @returns Its state, attempt count, and lease timing.
 */
export function decodeProvisionAttempt(row: Row): ProvisionAttemptFacts {
  const state: unknown = row.state;
  if (
    state !== "planned" &&
    state !== "unknown" &&
    state !== "running" &&
    state !== "succeeded" &&
    state !== "failed" &&
    state !== "cancelled"
  )
    throw new Error("Persisted create intent state is invalid");
  return {
    id: storedString(row.id),
    state,
    attemptCount: Number(row.attempt_count),
    leaseExpiresAtMs: Number(row.locked_until_ms),
  };
}

/**
 * Decodes a journal entry without interpreting its native ownership proof.
 * @param row - Previously recorded resource.
 * @returns Resource identity and observed details.
 */
export function decodeJournaledResource(row: Row): JournaledResource {
  return {
    id: storedString(row.id),
    kind: storedString(row.kind),
    ownership: document(row.ownership_json),
    details: document(row.details_json),
  };
}

/**
 * Decodes the frozen binding and its identity.
 * @param row - Resolved provision contract.
 * @returns Facts used to verify and replay the existing binding.
 */
export function decodeBoundContract(row: Row): BoundProvisionContract {
  return {
    contractHash: storedString(row.contract_hash),
    selectionHash: storedString(row.selection_hash),
    nodeId: storedString(row.node_id),
    storageBindings: JSON.parse(
      storedString(row.storage_bindings_json),
    ) as unknown,
  };
}

/** Read the original reservation disk binding without carrying native paths. */
function decodeCheckout(
  raw: string,
): NonNullable<FrozenProvisionInputs["checkout"]> {
  const value = document(raw);
  return {
    fence: CheckoutOperationFenceSchema.parse(value.fence),
    disks: CheckoutDiskSetSchema.parse(value.disks),
    restoreExecution: RestoreExecutionModeSchema.parse(value.restoreExecution),
    consumerId: storedString(value.consumerId),
    ...(typeof value.checkoutId === "string"
      ? { checkoutId: value.checkoutId }
      : {}),
    ...(Array.isArray(value.registrySources)
      ? {
          registrySources: value.registrySources.map((source) => ({
            versionId: storedString(source.versionId),
            replicaId: storedString(source.replicaId),
            targetRef: storedString(source.targetRef),
            proof: RegistryClosureProofSchema.parse(source.proof),
          })),
        }
      : {}),
  };
}
