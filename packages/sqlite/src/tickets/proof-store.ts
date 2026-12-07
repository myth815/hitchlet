import type {
  PreReadyTicketCleanupFacts,
  ReadyTicketCleanupFacts,
  TicketProofScope,
  TicketProofStore,
  TicketReadyProofFacts,
} from "@hitchlet/contracts/ticket-proof";
import type { Storage } from "../index.js";
import { isRecord, type ReadRow } from "../read-projection.js";
import {
  PRE_READY_CLEANUP_PROOF_SQL,
  TICKET_CLEANUP_PROOF_SQL,
  TICKET_READY_INVENTORY_SQL,
} from "./proof-queries.js";

/** Scalar fields before the SQLite integer projection is normalized. */
type StoredFacts<Facts> = {
  [Key in keyof Facts as Facts[Key] extends () => unknown
    ? never
    : Key]: NonNullable<Facts[Key]> extends number
    ? Facts[Key] | bigint
    : Facts[Key];
};

/** Converts SQLite integers to the same numeric facts as other storage adapters. */
type NumericFacts<Fields> = {
  [Key in keyof Fields]: Fields[Key] extends infer Value
    ? Value extends bigint
      ? number
      : Value
    : never;
};

type StoredReady = StoredFacts<TicketReadyProofFacts> & {
  readonly requirementsJson: string;
  readonly readyJson: string;
  readonly objectsJson: string;
  readonly managedJson: string;
};

type StoredReadyCleanup = StoredFacts<ReadyTicketCleanupFacts> & {
  readonly requirementsJson: string;
  readonly readyJson: string;
  readonly objectsJson: string;
  readonly managedJson: string;
  readonly cleanupJson: string;
};

type StoredPreReadyCleanup = StoredFacts<PreReadyTicketCleanupFacts> & {
  readonly requirementsJson: string;
  readonly createsJson: string;
  readonly managedJson: string;
  readonly cleanupJson: string;
};

/** Reads only the certified scope of each consumer Ticket proof. */
export class SQLiteTicketProofStore implements TicketProofStore {
  /**
   * Reads proof snapshots without writing to the allocation or ledger.
   * @param storage - SQLite read connection.
   */
  public constructor(private readonly storage: Pick<Storage, "get">) {}

  /**
   * Supplies one ready inventory snapshot.
   * @param scope - Authenticated owner and exact Lease generation.
   * @returns The matching ready facts, when available.
   */
  public async readReady(
    scope: TicketProofScope,
  ): Promise<TicketReadyProofFacts | undefined> {
    const row: StoredReady | undefined = await this.storage.get<StoredReady>(
      TICKET_READY_INVENTORY_SQL,
      parameters(scope),
    );
    if (row === undefined) return undefined;
    const {
      requirementsJson,
      readyJson,
      objectsJson,
      managedJson,
      ...facts
    }: StoredReady = row;
    return {
      ...normalizeNumbers(facts),
      readRequirements: decodeDocument.bind(undefined, requirementsJson),
      readReady: decodeDocument.bind(undefined, readyJson),
      readObjects: decodeDocument.bind(undefined, objectsJson),
      readManaged: decodeManaged.bind(undefined, managedJson),
    };
  }

  /**
   * Supplies one cleanup snapshot for a delivered allocation.
   * @param scope - Authenticated owner and exact Lease generation.
   * @returns The matching cleanup facts, when available.
   */
  public async readReadyCleanup(
    scope: TicketProofScope,
  ): Promise<ReadyTicketCleanupFacts | undefined> {
    const row: StoredReadyCleanup | undefined =
      await this.storage.get<StoredReadyCleanup>(
        TICKET_CLEANUP_PROOF_SQL,
        parameters(scope),
      );
    if (row === undefined) return undefined;
    const {
      requirementsJson,
      readyJson,
      objectsJson,
      managedJson,
      cleanupJson,
      ...facts
    }: StoredReadyCleanup = row;
    return {
      ...normalizeNumbers(facts),
      readRequirements: decodeDocument.bind(undefined, requirementsJson),
      readReady: decodeDocument.bind(undefined, readyJson),
      readObjects: decodeDocument.bind(undefined, objectsJson),
      readManaged: decodeManaged.bind(undefined, managedJson),
      readCleanup: decodeDocument.bind(undefined, cleanupJson),
    };
  }

  /**
   * Supplies one cleanup snapshot for an allocation that never reached ready.
   * @param scope - Authenticated owner and exact Lease generation.
   * @returns The matching journal and cleanup facts, when available.
   */
  public async readPreReadyCleanup(
    scope: TicketProofScope,
  ): Promise<PreReadyTicketCleanupFacts | undefined> {
    const row: StoredPreReadyCleanup | undefined =
      await this.storage.get<StoredPreReadyCleanup>(
        PRE_READY_CLEANUP_PROOF_SQL,
        parameters(scope),
      );
    if (row === undefined) return undefined;
    const {
      requirementsJson,
      createsJson,
      managedJson,
      cleanupJson,
      ...facts
    }: StoredPreReadyCleanup = row;
    return {
      ...normalizeNumbers(facts),
      readRequirements: decodeDocument.bind(undefined, requirementsJson),
      readCreates: decodeDocument.bind(undefined, createsJson),
      readManaged: decodeManaged.bind(undefined, managedJson),
      readCleanup: decodeDocument.bind(undefined, cleanupJson),
    };
  }
}

/**
 * Keeps the exact original owner and allocation filters in each statement.
 * @param scope - Owner and Ticket query scope.
 * @returns The parameters in SQLite placeholder order.
 */
function parameters(scope: TicketProofScope): [string, string, string, number] {
  return [scope.ticketId, scope.consumerId, scope.leaseId, scope.generation];
}

/**
 * Converts only SQLite integer values and preserves nulls and strings.
 * @param fields - The scalar columns from one proof snapshot.
 * @returns The same fields with JavaScript numeric values.
 */
function normalizeNumbers<Fields extends ReadRow>(
  fields: Fields,
): NumericFacts<Fields> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      typeof value === "bigint" ? Number(value) : value,
    ]),
  ) as NumericFacts<Fields>;
}

/**
 * Decodes one captured document when its proof reader needs it.
 * @param contents - The selected document.
 * @returns The unvalidated document in the producer's key order.
 */
function decodeDocument(contents: string): unknown {
  if (typeof contents !== "string")
    throw new TypeError("Ticket proof document is missing");
  return JSON.parse(contents) as unknown;
}

/**
 * Converts managed storage rows into the same resource kinds as delivery facts.
 * @param contents - The captured managed resource document.
 * @returns Managed resources with semantic reference kinds.
 */
function decodeManaged(contents: string): unknown {
  const resources: unknown = decodeDocument(contents);
  return Array.isArray(resources) ? resources.map(projectManaged) : resources;
}

/**
 * Projects a volume reference from the SQLite ledger.
 * @param resource - The stored managed resource.
 * @returns The corresponding managed fact.
 */
function projectManaged(resource: unknown): unknown {
  if (!isRecord(resource)) return resource;
  if (resource.kind === "storage_reference") return { ...resource, kind: null };
  if (resource.kind === "volume" && resource.ownership === "reference") {
    return { ...resource, kind: "storage_reference" };
  }
  return resource;
}
