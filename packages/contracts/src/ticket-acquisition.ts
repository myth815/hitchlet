import type { AdmissionLimit } from "./application-errors.js";
import type { Id, Sha256, UtcTimestamp } from "./common.js";
import type { AcquireRequest } from "./consumer.js";
import { canonicalJson } from "./canonical-json.js";
import { AcquireRequestSchema } from "./schemas.js";
import type { ExecutionRestoreFailure } from "./storage.js";

/** Public rejection reasons a consumer acquisition can retain under its original key. */
export type AcquireRejectionCode =
  | "invalid_request"
  | "environment_unsupported"
  | "not_found"
  | "queue_limit_exceeded"
  | "execution_restore_unavailable";

/** Why an original acquisition key is terminally closed. */
export type AcquireClosedReason = "withdrawn" | "history_retention";

/** Verified cleanup facts retained when the original Ticket history is pruned. */
export interface AcquireHistoryCleanupFacts {
  /** When the original Ticket was released. */
  readonly releasedAt: UtcTimestamp;
  /** Verified cleanup result recorded on the released Ticket. */
  readonly cleanupStatus: "complete" | "not_needed";
  /** Terminal reason of the released Ticket, when recorded. */
  readonly terminalReason: string | null;
  /** Allocations whose resources were verified released before pruning. */
  readonly allocationIds: readonly Id[];
  /** Terminal operations whose effects were verified before pruning. */
  readonly operationIds: readonly Id[];
}

/** Terminal facts shared by a closed decision and a closed-key acquire error. */
export interface AcquireClosedFacts {
  /** Original Ticket ID retained as evidence, or null when sealed before any Ticket was issued. */
  readonly ticketId: Id | null;
  /** Whether the caller withdrew the original key or history retention closed it. */
  readonly reason: AcquireClosedReason;
  /** When the terminal closure was recorded. */
  readonly closedAt: UtcTimestamp;
  /** Verified cleanup facts when history retention pruned the original Ticket. */
  readonly cleanup?: AcquireHistoryCleanupFacts;
}

/** Durable application information known for the original request key. */
export interface AcquireAcceptedDecision {
  readonly outcome: "accepted";
  /** Canonical fingerprint of the request the receipt was accepted under. */
  readonly requestHash: Sha256;
  /** Original Ticket accepted under the key. */
  readonly ticketId: Id;
}

/** Original admission rejection retained under the same key. */
export interface AcquireRejectedDecision {
  readonly outcome: "rejected";
  /** Canonical fingerprint of the rejected request. */
  readonly requestHash: Sha256;
  /** Stable public rejection reason. */
  readonly code: AcquireRejectionCode;
  /** Safe admission limit feedback retained with the original decision. */
  readonly admissionLimit?: AdmissionLimit;
  readonly executionReason?: ExecutionRestoreFailure;
}

/** Terminal application closure retained under the same key. */
export interface AcquireClosedDecision extends AcquireClosedFacts {
  readonly outcome: "closed";
  /** Canonical fingerprint of the request the closure applies to. */
  readonly requestHash: Sha256;
}

/** No original decision is stored for the authenticated consumer and key. */
export interface AcquireUnknownDecision {
  readonly outcome: "unknown";
  /** Canonical fingerprint that was looked up. */
  readonly requestHash: Sha256;
}

/**
 * Durable outcome of one consumer acquisition key.
 * History is never resumed from this value: leases and cleanup remain on the original Ticket and evidence ports.
 */
export type AcquireDecision =
  | AcquireAcceptedDecision
  | AcquireRejectedDecision
  | AcquireClosedDecision
  | AcquireUnknownDecision;

/** Verified cleanup evidence stored inside a persistently closed acquisition receipt. */
export interface AcquireClosedCleanupReceiptFacts {
  readonly releasedAtMs: number;
  readonly cleanupStatus: "complete" | "not_needed";
  readonly terminalReason: string | null;
  readonly allocationIds: readonly Id[];
  readonly operationIds: readonly Id[];
}

/** Terminal closure facts stored in the same idempotency authority as the original receipt. */
export interface AcquireClosedReceiptFacts {
  readonly reason: AcquireClosedReason;
  readonly closedAtMs: number;
  readonly ticketId: Id | null;
  readonly cleanup?: AcquireClosedCleanupReceiptFacts;
}

/**
 * Formats stored closed-key facts for the public decision and closed-key error.
 * @param closed - Persistently recorded terminal closure.
 * @returns Public timestamps and verified cleanup evidence.
 */
export function acquireClosedFacts(
  closed: AcquireClosedReceiptFacts,
): AcquireClosedFacts {
  return {
    ticketId: closed.ticketId,
    reason: closed.reason,
    closedAt: new Date(closed.closedAtMs).toISOString(),
    ...(closed.cleanup === undefined
      ? {}
      : {
          cleanup: {
            releasedAt: new Date(closed.cleanup.releasedAtMs).toISOString(),
            cleanupStatus: closed.cleanup.cleanupStatus,
            terminalReason: closed.cleanup.terminalReason,
            allocationIds: [...closed.cleanup.allocationIds],
            operationIds: [...closed.cleanup.operationIds],
          },
        }),
  };
}

/**
 * Computes the canonical fingerprint of one normalized consumer acquisition request.
 * Submission and lookup/withdraw share this function, including the automatic lease mode.
 * @param request - Original acquisition request, normalized by the public schema.
 * @param automaticLease - Whether the consumer contract automatically renews eligible leases.
 * @returns Lowercase SHA-256 hex digest used as the durable request hash.
 */
export function acquireRequestHash(
  request: AcquireRequest,
  automaticLease: boolean,
): string {
  const normalized: AcquireRequest = AcquireRequestSchema.parse(
    request,
  ) as unknown as AcquireRequest;
  return sha256Hex(
    canonicalJson(
      automaticLease ? { request: normalized, automaticLease } : normalized,
    ),
  );
}

// SHA-256 is implemented here because this module is bundled into browser clients
// and must produce the same fingerprint on every supported runtime.
const sha256Initial: readonly number[] = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
];

const sha256Round: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/**
 * Rotates a 32-bit word right by the given bit count.
 * @param value - Unsigned 32-bit word.
 * @param bits - Number of bits to rotate.
 * @returns The rotated word.
 */
function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * Computes a lowercase SHA-256 hex digest of UTF-8 text without runtime-specific crypto APIs.
 * @param input - Text to digest.
 * @returns Lowercase hexadecimal digest.
 */
function sha256Hex(input: string): string {
  const bytes: Uint8Array = new TextEncoder().encode(input);
  const bitLength: number = bytes.length * 8;
  const paddedLength: number = ((bytes.length + 9 + 63) >> 6) << 6;
  const padded: Uint8Array = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view: DataView = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  const state: number[] = [...sha256Initial];
  const words: number[] = new Array<number>(64).fill(0);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1)
      words[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index += 1) {
      const previous15: number = words[index - 15]!;
      const previous2: number = words[index - 2]!;
      const sigma0: number =
        rotr(previous15, 7) ^ rotr(previous15, 18) ^ (previous15 >>> 3);
      const sigma1: number =
        rotr(previous2, 17) ^ rotr(previous2, 19) ^ (previous2 >>> 10);
      words[index] =
        (words[index - 16]! + sigma0 + words[index - 7]! + sigma1) >>> 0;
    }
    let a: number = state[0]!;
    let b: number = state[1]!;
    let c: number = state[2]!;
    let d: number = state[3]!;
    let e: number = state[4]!;
    let f: number = state[5]!;
    let g: number = state[6]!;
    let h: number = state[7]!;
    for (let index = 0; index < 64; index += 1) {
      const sum1: number = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const choice: number = (e & f) ^ (~e & g);
      const temp1: number =
        (h + sum1 + choice + sha256Round[index]! + words[index]!) >>> 0;
      const sum0: number = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const majority: number = (a & b) ^ (a & c) ^ (b & c);
      const temp2: number = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    state[0] = (state[0]! + a) >>> 0;
    state[1] = (state[1]! + b) >>> 0;
    state[2] = (state[2]! + c) >>> 0;
    state[3] = (state[3]! + d) >>> 0;
    state[4] = (state[4]! + e) >>> 0;
    state[5] = (state[5]! + f) >>> 0;
    state[6] = (state[6]! + g) >>> 0;
    state[7] = (state[7]! + h) >>> 0;
  }
  return state
    .map((word: number): string => word.toString(16).padStart(8, "0"))
    .join("");
}
