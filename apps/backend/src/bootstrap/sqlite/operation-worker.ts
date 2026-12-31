import { SQLiteManagedNetworks } from "@hitchlet/sqlite/managed-networks";
import { ManagedNetworks } from "../../workflows/manage-network/managed-networks.js";
import { randomUUID } from "node:crypto";
import type { Storage } from "@hitchlet/sqlite";
import {
  SQLiteOperationStore,
  SQLiteHyperVUbuntuStore,
} from "@hitchlet/sqlite/execution";
import { SQLiteValidationStore } from "@hitchlet/sqlite/images";
import { admissionOpen } from "@hitchlet/sqlite/maintenance";
import { executionCreateJournalPolicy } from "../providers/execution-registry.js";
import {
  composeOperationWorker,
  type BackendOperationWorkerOptions,
} from "../providers/operation-worker.js";
import { createTicketReturns } from "./ticket-returns.js";
import { hasPendingVmStageCleanup } from "./vm-stage-cleanup-claim.js";
import type { BackendOperationWorker } from "../../workflows/provision-environment/operation-coordination.js";

export { AllocationCreateCalls } from "@hitchlet/execution-engine";

/**
 * Binds provisioning, recovery and cleanup to the original ledger.
 * @param input - Controller settings and the selected worker connection.
 * @returns The operation worker with the installed persistence ports.
 */
export function createOperationWorker(
  input: BackendOperationWorkerOptions & { storage: Storage },
): BackendOperationWorker {
  const { storage, ...options } = input;
  const now = options.now ?? Date.now;
  return composeOperationWorker(
    {
      ...options,
      hasPendingVmStageCleanup: (operation) =>
        hasPendingVmStageCleanup(storage, options.installationId, operation),
      networkAttachments:
        options.networkAttachments ??
        new ManagedNetworks(new SQLiteManagedNetworks(storage)),
    },
    {
      store: new SQLiteOperationStore(storage, executionCreateJournalPolicy),
      validations: new SQLiteValidationStore(storage, now),
      ubuntu: new SQLiteHyperVUbuntuStore(storage),
      ticketReturns: createTicketReturns(
        storage,
        now,
        options.id ?? randomUUID,
        options.events,
      ),
      canAdmit: (nodeId) => admissionOpen(storage, nodeId),
    },
  );
}
