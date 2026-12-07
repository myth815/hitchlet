import { createHash } from "node:crypto";
import type { ClaimedOperation, JournaledResource, OwnedResource, ProvisionPlan } from "@hitchlet/execution-contract";

/** Lifecycle owner selected when the allocation was reserved. */
export type OperationSubject =
  | TenantOperation
  | ValidationOperation
  | InfrastructureOperation;

/** Execution is owned by one original Ticket. */
interface TenantOperation
{
  /** Selects tenant delivery and return. */
  readonly kind: "tenant";
  /** Ticket that authorized the allocation. */
  readonly ticketId: string;
}

/** Execution is owned by one image qualification. */
interface ValidationOperation
{
  /** Selects qualification delivery and return. */
  readonly kind: "validation";
  /** Image qualification that authorized the allocation. */
  readonly validationId: string;
}

/** Execution is owned by the platform's infrastructure lifecycle. */
interface InfrastructureOperation
{
  /** Selects infrastructure completion. */
  readonly kind: "infrastructure";
}
/**
 * Reads the ownership requirement persisted atomically at the provision claim.
 * @param result - Durable claim metadata loaded from the original operation.
 * @returns Whether provisioning requires the create journal.
 */
export function creationJournalRequired(
  result: Readonly<Record<string, unknown>>,
): boolean
{
  const requirement: unknown = result.requiresCreateJournal;
  return requirement === 1 || requirement === true;
}

/**
 * Reads the execution mode recorded in the original operation.
 * @param intent - Durable operation intent.
 * @returns The recorded mode, if supplied.
 */
export function executionMode(
  intent: Readonly<Record<string, unknown>>,
): string | undefined
{
  const mode: unknown = intent.executionMode;
  return typeof mode === "string" ? mode : undefined;
}

/**
 * Checks the lifecycle owner recorded with the original allocation operation.
 * @param op - Original operation claim.
 * @returns The tenant, qualification or infrastructure identity.
 */
export function operationSubject(op: ClaimedOperation): OperationSubject
{
  if (op.purpose === "tenant" && typeof op.ticketId === "string")
  {
    return { kind: "tenant", ticketId: op.ticketId };
  }
  if (op.purpose === "validation" && typeof op.validationId === "string")
  {
    return { kind: "validation", validationId: op.validationId };
  }
  if (op.purpose === "infrastructure")
  {
    return { kind: "infrastructure" };
  }
  throw new Error("Operation allocation subject is invalid");
}
/**
 * Reads an object from frozen execution evidence.
 * @param value - Value from the durable record.
 * @returns The validated object.
 */
export function objectValue(value: unknown): Record<string, unknown>
{
  if (typeof value !== "object" || value === null || Array.isArray(value))
  {
    throw new Error(`Invalid persisted object (${typeof value})`);
  }
  return value as Record<string, unknown>;
}
/**
 * Reads a required execution identity or contract field.
 * @param value - Value from the durable record.
 * @returns The original nonempty string.
 */
export function stringField(value: unknown): string
{
  if (typeof value !== "string" || value.length === 0)
  {
    throw new Error("Persisted string field is missing");
  }
  return value;
}
/**
 * Restores the owned identities from a successful receipt.
 * @param value - Original persisted receipt.
 * @returns Sorted identities if the receipt provides a valid manifest.
 */
export function expectedManifest(value: unknown): string[] | undefined
{
  if (typeof value !== "string")
  {
    return undefined;
  }
  try
  {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    {
      return undefined;
    }
    const objects: unknown = (parsed as Record<string, unknown>).objects;
    if (!Array.isArray(objects))
    {
      return undefined;
    }
    const result: string[] = [];
    for (const item of objects)
    {
      if (typeof item !== "object" || item === null || Array.isArray(item))
      {
        return undefined;
      }
      const resource: Record<string, unknown> = item as Record<string, unknown>;
      if (resource.ownership !== "owned")
      {
        continue;
      }
      if (typeof resource.id !== "string" || typeof resource.kind !== "string")
      {
        return undefined;
      }
      result.push(`${resource.kind}:${resource.id}`);
    }
    return result.sort();
  } catch
  {
    return undefined;
  }
}
/**
 * Rebuilds owned cleanup evidence under the same frozen contract.
 * @param plan - Plan of the original allocation.
 * @param resource - Journaled provider resource.
 * @returns The resource only when the durable ownership matches.
 */
export function journaledOwnedResource(
  plan: ProvisionPlan,
  resource: JournaledResource,
): OwnedResource
{
  const { id, kind, ownership, details }: JournaledResource = resource;
  if (
    ![
      "container",
      "vm",
      "network_policy",
      "endpoint",
      "storage_reference",
      "volume",
    ].includes(kind)
  )
  {
    throw new Error("Managed resource journal contains an unsupported kind");
  }
  const identity: ProvisionPlan["identity"] = ownership as unknown as ProvisionPlan["identity"];
  if (
    identity.installationId !== plan.identity.installationId ||
    identity.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
    identity.connectionRevisionId !== plan.identity.connectionRevisionId ||
    identity.allocationId !== plan.identity.allocationId ||
    identity.generation !== plan.identity.generation ||
    identity.purpose !== plan.identity.purpose
  )
  {
    throw new Error(
      "Managed resource journal owner does not match the frozen Operation",
    );
  }
  return {
    id,
    kind: kind as OwnedResource["kind"],
    ownership: "owned",
    ...(typeof ownership.referenceKey === "string"
      ? { referenceKey: ownership.referenceKey }
      : {}),
    details,
    identity,
    contractHash: plan.resolved.contractHash,
    evidence: {
      artifactDigest: plan.artifact.digest,
      resourcesHash: hash(plan.resources),
      networkHash: hash(plan.resolved.network),
      mountsHash: hash(plan.resolved.mounts),
      accessProtocol: plan.accessProtocol,
    },
  };
}
/**
 * Computes a digest using the existing provision evidence encoding.
 * @param value - A frozen plan component.
 * @returns The hexadecimal SHA-256 digest.
 */
function hash(value: unknown): string
{
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
