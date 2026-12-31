import type { ManagedNetworks } from "../../workflows/manage-network/managed-networks.js";
import {
  AdminInstallationViewSchema,
  MachineDependencyViewSchema,
} from "@hitchlet/contracts/admin";
import { SQLiteManagementStore } from "@hitchlet/sqlite/administration";
import { SQLiteOperationStore } from "@hitchlet/sqlite/execution";
import { SQLiteMachineNodeStore } from "@hitchlet/sqlite/inventory";
import type { Storage } from "@hitchlet/sqlite";
import { ManagementService } from "../../workflows/manage-platform/management.js";
import { executionCreateJournalPolicy } from "../providers/execution-registry.js";
import type { TicketService } from "../tickets/tickets.js";
import type { DeviceVmRuntime } from "../providers/runtime/device-vm-runtime.js";

/**
 * Connects management reads and versioned writes to the local Controller adapters.
 * @param storage - Storage shared with managed Ticket and execution operations.
 * @param tickets - Shared application and query ports for this Controller.
 * @param now - Source for observation, retry and audit time.
 * @param deviceVmRuntime - Connected device channels for VM topology reads.
 * @returns Management entry point using named domain facts.
 */
export function createManagementService(
  storage: Storage,
  tickets: Pick<TicketService, "preview" | "queries"> & {
    managedNetworks?: Pick<ManagedNetworks, "list" | "close">;
    workspaceTemplates?: ConstructorParameters<
      typeof ManagementService
    >[0]["workspaceTemplates"];
  },
  now: () => number = Date.now,
  deviceVmRuntime?: DeviceVmRuntime,
  administratorBindings?: ConstructorParameters<
    typeof SQLiteManagementStore
  >[2],
): ManagementService {
  const store = new SQLiteManagementStore(storage, now, administratorBindings);
  const inventory = new SQLiteMachineNodeStore(storage, now, deviceVmRuntime);
  return new ManagementService(
    {
      reads: store,
      writes: store,
      preview: tickets.preview.bind(tickets),
      ...(tickets.workspaceTemplates
        ? { workspaceTemplates: tickets.workspaceTemplates }
        : {}),
      ...(tickets.managedNetworks
        ? { managedNetworks: tickets.managedNetworks }
        : {}),
      ticket: tickets.queries.getAny.bind(tickets.queries),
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
