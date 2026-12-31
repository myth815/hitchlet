import { SQLiteCheckoutStorage } from "@hitchlet/sqlite/checkout-storage";
import {
  SQLiteCheckoutPlacement,
  type RegistryStagePlacement,
} from "@hitchlet/sqlite/checkout-placement";
import type { Storage } from "@hitchlet/sqlite";
import {
  SQLiteHitchletTicketLedger,
  SQLiteTicketCommandJournal,
  SQLiteTicketDelegationDirectory,
  SQLiteTicketStore,
  SQLiteTicketTerminationStore,
} from "@hitchlet/sqlite/tickets";
import {
  composeTicketService,
  type TicketService,
  type TicketServiceOptions,
} from "../tickets/tickets.js";
import { createTicketQueries } from "./queries.js";

export type { AcquireResult, TicketService } from "../tickets/tickets.js";

/**
 * Selects SQLite for the Ticket ports of one Controller.
 * @param options - The selected ledger and the Controller's scheduling configuration.
 * @returns Ticket commands and their shared query service.
 */
export function createTicketService(
  options: Omit<
    TicketServiceOptions,
    | "placement"
    | "journal"
    | "queries"
    | "termination"
    | "delegation"
    | "refreshSimulatorObservation"
  > & {
    storage: Storage;
    checkoutStorage?: SQLiteCheckoutStorage;
    checkoutRegistryStagePlacement?: RegistryStagePlacement;
  },
): TicketService {
  const {
    storage,
    checkoutStorage = new SQLiteCheckoutStorage(storage),
    checkoutRegistryStagePlacement,
    ...config
  } = options;
  const ledger = new SQLiteHitchletTicketLedger(
    storage,
    config.now ?? Date.now,
  );
  const checkoutPlacement = new SQLiteCheckoutPlacement(
    storage,
    checkoutStorage,
    checkoutRegistryStagePlacement,
  );
  const placement = new SQLiteTicketStore(storage, ledger, checkoutPlacement);
  return composeTicketService({
    ...config,
    resolveEnvironmentDisks:
      checkoutStorage.resolveEnvironmentDisks.bind(checkoutStorage),
    observeEnvironment: checkoutPlacement.observe.bind(checkoutPlacement),
    placement,
    journal: new SQLiteTicketCommandJournal(storage),
    queries: createTicketQueries(storage, config.now),
    termination: new SQLiteTicketTerminationStore(storage),
    delegation: new SQLiteTicketDelegationDirectory(storage),
    refreshSimulatorObservation:
      placement.refreshSimulatorFixtureObservation.bind(placement),
  });
}
