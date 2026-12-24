import type { AdminCommandStore } from "@hitchlet/audit";

/**
 * Management recovery boundary. Only commands admitted by the management
 * contract are journaled; one-time secret endpoints are excluded before this port.
 */
export class AdminCommandJournal {
  private readonly store: AdminCommandStore;
  constructor(store: AdminCommandStore) {
    this.store = store;
  }
  prepare(...args: Parameters<AdminCommandStore["prepare"]>) {
    return this.store.prepare(...args);
  }
  complete(...args: Parameters<AdminCommandStore["complete"]>) {
    return this.store.complete(...args);
  }
  receipts(consumerId: string) {
    return this.store.receipts(consumerId);
  }
  review(...args: Parameters<AdminCommandStore["review"]>) {
    return this.store.review(...args);
  }
}
