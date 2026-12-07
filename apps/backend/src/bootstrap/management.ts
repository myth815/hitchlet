import {
  AdminInstallationViewSchema,
  MachineDependencyViewSchema,
} from "@hitchlet/contracts/admin";
import type { ExecutionSelection } from "@hitchlet/execution-engine";
import { SQLiteManagementStore } from "@hitchlet/sqlite/administration";
import { SQLiteOperationStore } from "@hitchlet/sqlite/execution";
import { SQLiteMachineNodeStore } from "@hitchlet/sqlite/inventory";
import type { Storage } from "@hitchlet/sqlite";
import { ManagementService } from "../workflows/manage-platform/management.js";
import { executionCreateJournalPolicy } from "./providers/execution-registry.js";
import { createTicketQueries } from "./tickets/queries.js";
import { createTicketService } from "./tickets/tickets.js";

/**
 * Connects management reads and versioned writes to the local Controller adapters.
 * @param storage - Storage shared with managed Ticket and execution operations.
 * @param now - Source for observation, retry and audit time.
 * @param enabledExecutionMode - Runtime availability used during Ticket preview.
 * @returns Management entry point using named domain facts.
 */
export function createManagementService(
  storage: Storage,
  now: () => number = Date.now,
  enabledExecutionMode?: ExecutionSelection,
): ManagementService {
  const store = new SQLiteManagementStore(storage, now);
  const inventory = new SQLiteMachineNodeStore(storage, now);
  const ticketQueries = createTicketQueries(storage, now);
  const tickets = createTicketService({
    storage,
    now,
    ...(enabledExecutionMode ? { enabledExecutionMode } : {}),
  });
  return new ManagementService(
    {
      reads: store,
      writes: store,
      preview: tickets.preview.bind(tickets),
      ticket: ticketQueries.getAny.bind(ticketQueries),
      recovery: new SQLiteOperationStore(storage, executionCreateJournalPolicy),
      machines: async () =>
        MachineDependencyViewSchema.array().parse(
          await inventory.listMachineDependencies(),
        ),
      installation: async () => {
        const installation = await inventory.getInstallation();
        return installation === undefined
          ? undefined
          : AdminInstallationViewSchema.parse(installation);
      },
    },
    now,
  );
}
