import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  ReadyInventoryQuerySchema,
  StartupToolReceiptSchema,
  type StartupToolReceipt,
  TicketReadyInventorySchema,
  CleanupProofIdentitySchema,
  type ReadyInventoryQuery,
  type TicketReadyInventory,
} from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { TicketReadyInventoryPort } from "@hitchlet/contracts/ticket-operations";
import type {
  TicketProofManifest,
  TicketProofStore,
  TicketReadyProofFacts,
} from "@hitchlet/contracts/ticket-proof";
import {
  containerGroupFromRequirements,
  expectedContainerKinds,
  memberDetailsSchema,
} from "@hitchlet/contracts/internal";
import { groupInventory } from "./group-inventory.js";

/** The certified public fields for one owned object. */
type PublicObject = TicketReadyInventory["objects"][number];

/** The receipt's additional group details, kept for certificate checks. */
type ObjectDetails = z.infer<typeof memberDetailsSchema> | null | undefined;

/** An owned object with its original member details. */
type OwnedObject = PublicObject & {
  /** Member-specific evidence recorded by the producer. */
  readonly details?: ObjectDetails;
};

/** Both possible ownership kinds in a producer receipt. */
type InventoryEntry = OwnedObject | (Omit<OwnedObject, "kind" | "ownership"> & {
  /** The concrete kind used by a storage reference. */
  readonly kind: "storage_reference";
  /** An existing object used by the allocation. */
  readonly ownership: "reference";
});

/** The identity and manifest properties used to bind a delivery receipt. */
interface ReadyReceipt
{
  /** The producer's original allocation identity. */
  readonly identity: PublicObject["identity"];
  /** The effective provisioning contract digest. */
  readonly contractHash: string;
  /** The manifest identifier. */
  readonly manifestId: string;
  /** The manifest digest. */
  readonly manifestHash: string;
  /** All objects certified in the receipt. */
  readonly objectIds: readonly string[];
  /** Original startup tools verified before the allocation was delivered. */
  readonly startupTools?: StartupToolReceipt[] | undefined;
}

/** A present managed object matched against the receipt. */
type ManagedEntry = Pick<InventoryEntry, "id" | "kind" | "ownership" | "identity">;

/** Safe metadata emitted when ready proof cannot be certified. */
interface ReadyProofDiagnostic
{
  /** The authenticated consumer. */
  readonly consumerId: string;
  /** The original Ticket. */
  readonly ticketId: string;
  /** The exact Lease supplied in the query. */
  readonly leaseId: string;
  /** The allocation generation supplied in the query. */
  readonly generation: number;
  /** Name of the check that rejected the proof. */
  readonly check: string;
  /** Sanitized path for a schema failure. */
  readonly path?: string;
}

const Id: z.ZodString = z.string().min(1).max(512);
const Hash: z.ZodString = z.string().regex(/^[a-f0-9]{64}$/);
const publicObjectShape: (typeof TicketReadyInventorySchema.shape.objects.element)["shape"] =
  TicketReadyInventorySchema.shape.objects.element.shape;
const ObjectRecord: z.ZodObject<typeof publicObjectShape & {
  /** Producer-provided member details can be absent. */
  details: z.ZodOptional<z.ZodNullable<typeof memberDetailsSchema>>;
}> = z.object({ ...publicObjectShape, details: memberDetailsSchema.nullish() });
// Account for every receipt entry; only owned entries belong to the public proof.
const InventoryObject: z.ZodType<InventoryEntry> = z.discriminatedUnion("ownership", [
  ObjectRecord,
  ObjectRecord.extend({
    kind: z.literal("storage_reference"),
    ownership: z.literal("reference"),
  }),
]);
const Ready: z.ZodType<ReadyReceipt> = z.object({
  identity: CleanupProofIdentitySchema,
  contractHash: Hash,
  manifestId: Id,
  manifestHash: Hash,
  objectIds: z.array(Id).min(3),
  startupTools: z.array(StartupToolReceiptSchema).max(20).optional(),
});
// The consumer proof exposes only the canonical identity fields.
const managedShape: Pick<typeof publicObjectShape, "id" | "kind" | "ownership"> & {
  /** Managed records must still be present. */
  state: z.ZodLiteral<"present">;
  /** Strip internal identity fields before comparing with the receipt. */
  identity: z.ZodObject<typeof CleanupProofIdentitySchema.shape>;
} = {
  id: Id,
  kind: publicObjectShape.kind,
  ownership: publicObjectShape.ownership,
  state: z.literal("present"),
  identity: z.object(CleanupProofIdentitySchema.shape),
};
const ManagedObject: z.ZodType<ManagedEntry> = z.discriminatedUnion("ownership", [
  z.object(managedShape),
  z.object({
    ...managedShape,
    kind: z.literal("storage_reference"),
    ownership: z.literal("reference"),
  }),
]);
/**
 * Rejects proof when an invariant is absent.
 * @param value - Result of the proof check.
 * @throws An application conflict when the check fails.
 */
function requireProof(value: unknown): void
{
  if (!value)
  {
    throw new ApplicationError("conflict");
  }
}

/**
 * Reads the canonical integer from verified proof facts.
 * @param value - Persisted count, version, or timestamp.
 * @returns The validated nonnegative safe integer.
 * @throws An application conflict for invalid evidence.
 */
function num(value: unknown): number
{
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
  {
    throw new ApplicationError("conflict");
  }
  return value;
}

/**
 * Returns sorted, kind-qualified identities for exact manifest comparison.
 * @param items - Managed or receipt objects.
 * @returns Each kind and identifier in deterministic order.
 */
function ids(items: readonly Pick<InventoryEntry, "id" | "kind">[]): string[]
{
  const keys: string[] = [];
  for (const item of items)
  {
    keys.push(`${item.kind}:${item.id}`);
  }
  return keys.sort();
}

/**
 * Projects an owned object to only the public receipt fields.
 * @param object - Verified owned object with internal member details.
 * @returns Owned object without member details.
 */
function publicObject({ details: _details, ...object }: OwnedObject): PublicObject
{
  return object;
}

/** Builds a consumer-ready inventory from the verified delivery receipt. */
export class TicketReadyInventoryReader implements TicketReadyInventoryPort
{
  /**
   * Connects verified delivery facts to the original manifest producer.
   * @param store - Owner-scoped ready facts.
   * @param manifest - Canonical Environment manifest digest.
   * @param now - Controller clock in milliseconds.
   * @param rejectDiagnostic - Optional sink for safe rejection metadata.
   */
  public constructor(
    private readonly store: Pick<TicketProofStore, "readReady">,
    private readonly manifest: TicketProofManifest,
    private readonly now: () => number = Date.now,
    private readonly rejectDiagnostic?: (value: ReadyProofDiagnostic) => void,
  )
  {
  }
  /**
   * Certifies the original ready inventory for the requested Lease.
   * @param consumerId - Authenticated owner.
   * @param ticketId - Original Ticket identifier.
   * @param input - Lease generation and optional expected allocation facts.
   * @returns Verified ready inventory, when present.
   */
  public async read(
    consumerId: string,
    ticketId: string,
    input: ReadyInventoryQuery,
  ): Promise<TicketReadyInventory | null>
  {
    Id.parse(consumerId);
    z.string().uuid().parse(ticketId);
    const q: ReadyInventoryQuery = ReadyInventoryQuerySchema.parse(input);
    const facts: TicketReadyProofFacts | undefined = await this.store.readReady(
      { ticketId, consumerId, leaseId: q.leaseId, generation: q.generation },
    );
    if (!facts)
    {
      return null;
    }
    let check: string = "record_shape";
    try
    {
      const readAtMs: number = this.now();
      const group: ReturnType<typeof containerGroupFromRequirements> = containerGroupFromRequirements(facts.readRequirements());
      const expectedKinds: string[] = expectedContainerKinds(group);
      const readyDocument: unknown = facts.readReady();
      const ready: ReadyReceipt = Ready.parse(readyDocument);
      const rawObjects: unknown = facts.readObjects();
      const inventory: InventoryEntry[] = z.array(InventoryObject).parse(rawObjects);
      const objects: OwnedObject[] = z.array(ObjectRecord).length(expectedKinds.length)
        .parse(inventory.filter((object: InventoryEntry): boolean => object.ownership === "owned"));
      const managed: ManagedEntry[] = z.array(ManagedObject).parse(facts.readManaged());
      const identity: ReadyReceipt["identity"] = ready.identity;
      check = "ticket_lease_identity";
      requireProof(
        facts.ticketId === ticketId &&
          facts.consumerId === consumerId &&
          facts.leaseId === q.leaseId &&
          num(facts.generation) === q.generation &&
          num(facts.allocationGeneration) === q.generation,
      );
      check = "ready_lifecycle";
      requireProof(
        facts.ticketPhase === "ready" &&
          facts.leaseState === "active" &&
          num(facts.expiresAtMs) > readAtMs &&
          (facts.claimedAtMs !== null
            ? num(facts.claimedAtMs) > 0 && num(facts.claimedAtMs) <= readAtMs
            : num(facts.claimByMs) > readAtMs) &&
          facts.desiredState === "present" &&
          facts.observedState === "running" &&
          facts.allocationCleanup === "running" &&
          num(facts.manifestComplete) === 1 &&
          facts.executionMode === "docker" &&
          num(facts.readyAtMs) > 0 &&
          num(facts.readyAtMs) <= readAtMs &&
          num(facts.claimCount) > 0 &&
          num(facts.uncommittedClaims) === 0 &&
          num(facts.unknownOperations) === 0,
      );
      check = "provision_binding";
      requireProof(
        identity.allocationId === facts.allocationId &&
          identity.generation === q.generation &&
          identity.controlVersion === num(facts.controlVersion) &&
          ready.contractHash === facts.contractHash &&
          ready.manifestId === facts.manifestId &&
          facts.provisionId === identity.operationId &&
          facts.provisionKind === "allocation.provision" &&
          facts.provisionState === "succeeded" &&
          facts.provisionInstallationId === identity.installationId &&
          num(facts.provisionGeneration) === identity.generation &&
          num(facts.provisionControlVersion) === identity.controlVersion &&
          facts.provisionRuntimeId === identity.runtimeIdentityId &&
          facts.provisionConnectionId === identity.connectionRevisionId,
      );
      check = "manifest_membership";
      requireProof(
        new Set<string>(ids(objects)).size === expectedKinds.length &&
          equal(objects.map((object: OwnedObject): string => object.kind).sort(), expectedKinds),
      );
      check = "owned_identity";
      requireProof(
        inventory.every(
          (o: InventoryEntry): boolean =>
            equal(o.identity, identity) &&
            o.contractHash === ready.contractHash,
        ) &&
          managed.every((o: ManagedEntry): boolean => equal(o.identity, identity)) &&
          equal(ids(inventory), ids(managed)) &&
          new Set<string>(ready.objectIds).size === inventory.length &&
          equal([...ready.objectIds].sort(), inventory.map((o: InventoryEntry): string => o.id).sort()),
      );
      // Preserve producer key order when recomputing the existing manifest.
      const rawReady: ReadyReceipt = readyDocument as ReadyReceipt;
      const actual: ReturnType<TicketProofManifest> = this.manifest(
        {
          identity: rawReady.identity,
          resolved: { contractHash: ready.contractHash },
        },
        rawObjects as InventoryEntry[],
      );
      check = "manifest_digest";
      requireProof(
        actual.manifestId === ready.manifestId &&
          actual.manifestHash === ready.manifestHash,
      );
      check = "output_schema";
      const output: TicketReadyInventory = TicketReadyInventorySchema.parse({
        version: "1.0",
        ticketId,
        consumerId,
        leaseId: q.leaseId,
        generation: q.generation,
        allocationId: facts.allocationId,
        controlVersion: identity.controlVersion,
        manifest: { id: ready.manifestId, hash: ready.manifestHash },
        createIdentity: identity,
        objects: objects.map(publicObject),
        ...(ready.startupTools === undefined ? {} : { startupTools: ready.startupTools }),
        ...(group === undefined
          ? {}
          : {
              containerGroup: groupInventory(
                group,
                facts.primaryDigest,
                inventory,
              ),
            }),
        completeness: "complete",
        ticketPhase: "ready",
        leaseState: "active",
        readyAtMs: num(facts.readyAtMs),
        readAtMs,
        producer: "controller.allocation.ready",
        basis: "persisted_ready_manifest",
        nativeObservedAtRead: false,
      });
      const expected: NonNullable<ReadyInventoryQuery["expected"]> = {
        allocationId: output.allocationId,
        controlVersion: output.controlVersion,
        manifestId: output.manifest.id,
        manifestHash: output.manifest.hash,
      };
      check = "expected_query";
      for (const [key, value] of Object.entries(q.expected ?? {}))
      {
        requireProof(expected[key as keyof typeof expected] === value);
      }
      return output;
    }
    catch (error: unknown)
    {
      try
      {
        const first: z.ZodIssue | undefined = error instanceof z.ZodError ? error.issues[0] : undefined;
        const path: string | undefined = first?.path
          .filter(
            (part: PropertyKey): boolean =>
              typeof part === "number" ||
              (typeof part === "string" && /^[A-Za-z0-9_]+$/.test(part)),
          )
          .slice(0, 12)
          .join(".");
        this.rejectDiagnostic?.({
          consumerId,
          ticketId,
          leaseId: q.leaseId,
          generation: q.generation,
          check,
          ...(path ? { path } : {}),
        });
      }
      catch
      {
        /* Diagnostic failure never changes the original rejection. */
      }
      if (error instanceof ApplicationError)
      {
        throw error;
      }
      throw new ApplicationError("conflict");
    }
  }
}
