import type { z } from "zod";
import type { CleanupProofIdentitySchema } from "./cleanup-proof.js";

/** Identity and generation of a proof requested by the authenticated owner. */
export interface TicketProofScope {
  readonly ticketId: string;
  readonly consumerId: string;
  readonly leaseId: string;
  readonly generation: number;
}

/** Common persisted allocation, Lease, and capacity observations. */
interface TicketProofFacts {
  readonly ticketId: string;
  readonly consumerId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly leaseState: string;
  readonly allocationId: string;
  readonly controlVersion: number;
  readonly desiredState: string;
  readonly observedState: string;
  readonly allocationCleanup: string;
  readonly manifestId: string | null;
  readonly manifestComplete: number;
  readonly contractHash: string | null;
  readonly claimCount: number;
  /** @returns The requirements frozen for the selected image artifact. */
  readRequirements(): unknown;
  /** @returns Observed managed resources for the proof's allocation. */
  readManaged(): unknown;
}

/** Facts common to proofs backed by a completed delivery manifest. */
interface DeliveredTicketProofFacts extends TicketProofFacts {
  readonly ticketPhase: string;
  readonly allocationGeneration: number;
  readonly executionMode: string | null;
  readonly primaryDigest: string;
  /** @returns The delivery proof in producer key order for manifest verification. */
  readReady(): unknown;
  /** @returns The delivery inventory in its original producer key order. */
  readObjects(): unknown;
}

/** The exact delivery and capacity facts required to certify ready inventory. */
export interface TicketReadyProofFacts extends DeliveredTicketProofFacts {
  readonly readyAtMs: number | null;
  readonly expiresAtMs: number | null;
  readonly claimedAtMs: number | null;
  readonly claimByMs: number | null;
  readonly provisionId: string;
  readonly provisionState: string;
  readonly provisionKind: string;
  readonly provisionInstallationId: string | null;
  readonly provisionGeneration: number;
  readonly provisionControlVersion: number;
  readonly provisionRuntimeId: string | null;
  readonly provisionConnectionId: string | null;
  readonly uncommittedClaims: number;
  readonly unknownOperations: number;
}

/** A completed return for an allocation that previously reached ready. */
export interface ReadyTicketCleanupFacts extends DeliveredTicketProofFacts {
  readonly ticketCleanup: string;
  readonly accessProtocol: string | null;
  readonly revokedAtMs: number | null;
  readonly networkEnforcement: string;
  readonly unreleasedClaims: number;
  readonly unresolvedOperations: number;
  /** @returns Cleanup operation evidence at the final allocation control version. */
  readCleanup(): unknown;
}

/** Original create and verified cleanup facts for a Ticket never delivered as ready. */
export interface PreReadyTicketCleanupFacts extends TicketProofFacts {
  readonly phase: string;
  readonly readyAt: number | null;
  readonly ticketCleanup: string;
  readonly revokedAt: number | null;
  readonly resolvedId: string | null;
  readonly runtimeIdentityId: string | null;
  readonly networkEnforcement: string;
  readonly installationId: string | null;
  readonly unreleasedClaims: number;
  readonly unresolvedOperations: number;
  /** @returns Original create operations and their observed effects. */
  readCreates(): unknown;
  /** @returns Cleanup operation evidence at the final allocation control version. */
  readCleanup(): unknown;
}

/** Supplies one owner-scoped, consistent read per proof kind. */
export interface TicketProofStore {
  /**
   * Reads the delivered Ticket's ready facts.
   * @param scope - Authenticated owner and exact Lease generation.
   * @returns The matching snapshot, when available.
   */
  readReady(
    scope: TicketProofScope,
  ): Promise<TicketReadyProofFacts | undefined>;
  /**
   * Reads return facts backed by a ready delivery manifest.
   * @param scope - Authenticated owner and exact Lease generation.
   * @returns The matching snapshot, when available.
   */
  readReadyCleanup(
    scope: TicketProofScope,
  ): Promise<ReadyTicketCleanupFacts | undefined>;
  /**
   * Reads return facts backed by the original create journal.
   * @param scope - Authenticated owner and exact Lease generation.
   * @returns The matching snapshot, when available.
   */
  readPreReadyCleanup(
    scope: TicketProofScope,
  ): Promise<PreReadyTicketCleanupFacts | undefined>;
}

/** Identity required to verify ownership of a consumer Ticket's inventory. */
type TicketProofIdentity = z.infer<typeof CleanupProofIdentitySchema>;

/** Resource identity and details used by the allocation manifest builder. */
export interface TicketProofManifestObject {
  readonly id: string;
  readonly kind:
    | "container"
    | "volume"
    | "network_policy"
    | "vm"
    | "storage_reference";
  readonly ownership: "owned" | "reference";
  readonly identity: TicketProofIdentity;
  readonly contractHash: string;
  readonly details?: Readonly<Record<string, unknown>> | null | undefined;
}

/** Recomputes the canonical Environment manifest against verified Ticket proof facts. */
export type TicketProofManifest = (
  plan: {
    readonly identity: TicketProofIdentity;
    readonly resolved: { readonly contractHash: string };
  },
  objects: readonly TicketProofManifestObject[],
) => { readonly manifestId: string; readonly manifestHash: string };
