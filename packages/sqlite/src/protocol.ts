import type {
  AtomicOutcome,
  CommitState,
} from "@differentiableai/foundation/persistence";
import type { TicketCommitResult } from "@differentiableai/foundation/tickets";

/** Durable outcome of an original Foundation Ticket write through the SQLite worker. */
export type FoundationTicketOutcome = AtomicOutcome<
  Extract<TicketCommitResult, { kind: "committed" }>,
  Exclude<TicketCommitResult, { kind: "committed" }>
>;

/** The worker replies only after SQLite settles the native transaction. */
export type FoundationTicketWorkerOutcome = Exclude<
  FoundationTicketOutcome,
  { state: CommitState.Unknown }
>;

export type SqlValue = string | number | bigint | Buffer | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;
export type Statement =
  | {
      kind: "run";
      sql: string;
      params?: readonly SqlValue[];
      expectChanges?: number;
    }
  | {
      kind: "get" | "all";
      sql: string;
      params?: readonly SqlValue[];
    };
export type RunResult = { changes: bigint; lastInsertRowid: bigint };

/** Atomic write intent for one Foundation resource contract ledger. */
export interface FoundationTicketWrite {
  /** Stable ID of this ledger and its resource contract tree. */
  readonly ledgerId: string;
  /** Latest committed revision observed when preparing the command. */
  readonly expectedRevision: number;
  /** Complete ledger with one new command and an unstamped receipt. */
  readonly snapshot: string;
  /** Earliest accepted database time, in Unix milliseconds. */
  readonly notBefore: number | null;
  /** Exclusive upper bound on the database time, in Unix milliseconds. */
  readonly before: number | null;
  /** Existing Hitchlet resource statements tied to this specific command. */
  readonly companionStatements: readonly Statement[];
}

export type Command =
  | { kind: "run" | "get" | "all"; sql: string; params?: readonly SqlValue[] }
  | { kind: "batch"; statements: readonly Statement[] }
  | { kind: "foundation-ticket-commit"; write: FoundationTicketWrite }
  | { kind: "backup"; destination: string }
  | { kind: "check" }
  | { kind: "close" };
export type Reply = {
  id: number;
  result?: unknown;
  error?: { code: string; message: string };
};
export type Request = { id: number; command: Command };
