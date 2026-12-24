import type { Storage } from "../index.js";
import type { MachineAdmissionContext } from "@hitchlet/capacity";
import { loadMachineAdmission as loadMachineAdmissionSnapshot } from "./machine-admission.js";

export {
  SQLiteIdempotencyStore,
  type IdempotencyRecord,
} from "../idempotency-store.js";
export { SQLiteTicketCommandJournal } from "./command-journal.js";
export { SQLiteTicketDeadlineStore } from "./deadline-store.js";
export { SQLiteTicketTerminationStore } from "./termination-store.js";
export { FoundationTicketStore } from "./foundation-ticket-store.js";
export { SQLiteHitchletTicketLedger } from "./hitchlet-ticket-ledger.js";
export { SQLiteTicketViewReader } from "./ticket-views.js";
export { SQLiteTicketReturnEvidenceSource } from "./return-evidence.js";
export { SQLiteTicketProofStore } from "./proof-store.js";
export { SQLiteRenewalStore } from "./renewal-store.js";
export { SQLiteTicketStore } from "./reservation-store.js";
export {
  collaboratorMaintenanceHoldMarker,
  machineAdmissionFence,
  prepareMachineAdmission,
} from "./machine-admission.js";
export { delegatedAuthorityUntilSql } from "./delegation-authority.js";
export { SQLiteTicketDelegationDirectory } from "./delegations.js";

/**
 * Reads the domain admission context and opaque fence for one machine.
 * @param db - Active Controller storage.
 * @param machineId - Machine whose admission facts are required.
 * @param now - Observation time in milliseconds.
 * @returns The admission context and opaque fence.
 */
export async function loadMachineAdmission(
  db: Storage,
  machineId: string,
  now: number,
): Promise<{ material: string; context: MachineAdmissionContext }> {
  const { material, context } = await loadMachineAdmissionSnapshot(
    db,
    machineId,
    now,
  );
  return { material, context };
}
