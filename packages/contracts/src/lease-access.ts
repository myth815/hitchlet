import type { VmAllocationIdentity } from "./vm-runtime-identity.js";

/** Current domain facts shared by access grants and console operations. */
export interface LeaseAccessFacts {
  /** Current Ticket phase. */
  readonly phase: string;
  /** Current Lease state. */
  readonly leaseState: string;
  /** Desired environment state. */
  readonly desiredState: string;
  /** Last observed environment state. */
  readonly observedState: string;
  /** Time of first use, when confirmed. */
  readonly claimedAtMs: number | null;
  /** Current Lease generation. */
  readonly generation: number | null;
  /** Current Lease expiration timestamp. */
  readonly expiresAtMs: number | null;
  /** Whether network access was revoked, or null when unknown. */
  readonly networkRevoked: boolean | null;
  /** Whether storage access was revoked, or null when unknown. */
  readonly storageRevoked: boolean | null;
  /** Live deadline of the delegated authority, when applicable. */
  readonly authorityUntilMs?: number;
}

/** Owner-scoped Lease and the application facts used to issue access. */
export interface LeaseAccessContext {
  /** Current Lease identity. */
  readonly leaseId: string;
  /** Current Lease version. */
  readonly leaseVersion: number;
  /** Execution backend selected for this Lease. */
  readonly executionMode: string | null;
  /** Proven by the original Runtime receipt for this allocation generation. */
  readonly managedConsole?: true;
  /** Reference to encrypted access material, when present. */
  readonly accessSecretRef: string | null;
  /** Current facts required by the shared accessibility rule. */
  readonly facts: LeaseAccessFacts;

  /**
   * Reads the original accepted request after eligibility is established.
   * @returns The accepted request to validate for access issuance.
   * @throws The original request is unavailable or unreadable.
   */
  readAcceptedRequest(): unknown;

  /**
   * Reads endpoint details from the recorded delivery after access material is required.
   * @returns The delivered endpoint details, when present.
   * @throws A present delivery record is unreadable.
   */
  readDeliveryAccess(): unknown;
}

/** Reads the current Lease facts within its authenticated owner's scope. */
export interface LeaseAccessReadPort {
  /**
   * Reads the Ticket and its current Lease for the given owner.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Authenticated owner.
   * @returns The scoped context, when available.
   */
  readLeaseAccessContext(
    ticketId: string,
    consumerId: string,
  ): Promise<LeaseAccessContext | undefined>;
}

/** Reads the exact owned VM used by the Lease console capability. */
export interface ConsoleLeaseReadPort extends LeaseAccessReadPort {
  /**
   * Reads the unique VM tied to the current allocation generation.
   * @param ticketId - Original Ticket identifier.
   * @param consumerId - Authenticated owner.
   * @returns The native VM identity when exactly one scoped target is confirmed.
   */
  readConsoleIdentity(
    ticketId: string,
    consumerId: string,
  ): Promise<VmAllocationIdentity | undefined>;
}
