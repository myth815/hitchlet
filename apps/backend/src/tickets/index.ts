/** Ticket entry points for backend transport, scheduling and atomic persistence. */
export {
  TicketLifecycleEvent,
  TicketLifecycleEvents,
} from "./events/ticket-lifecycle-events.js";
export {
  isExistingTicketRoute,
  registerTicketRoutes,
} from "./http/ticket-routes.js";
export {
  createConsumerTicketLifecycle,
  type ConsumerTicketLifecycle,
} from "./lifecycle/consumer-ticket-lifecycle.js";
export { createLeaseService, type LeaseService } from "./lifecycle/leases.js";
export { TicketDeadlines } from "./lifecycle/ticket-deadlines.js";
export {
  createTicketService,
  type TicketService,
} from "./lifecycle/tickets.js";
export { createTicketQueries, type TicketQueries } from "./read/queries.js";
