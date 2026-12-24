import type {
  AcquireDecision,
  AcquireRequest,
  ConsumerAcquireReceipt,
  ConsumerTicketSummary,
  ConsumerTicketView,
  ConsumerTicketWriteOptions,
  CursorPage,
  Id,
  PreparedConsumerAcquireCommand,
  PreparedConsumerEndCommand,
  TicketClient,
  TicketListQuery,
} from "@hitchlet/contracts/public";
import {
  consumerTicketApplication,
  type ConsumerTicketApplicationActions,
} from "./consumer-ticket-application.js";
import {
  consumerTicketResource,
  type ConsumerTicketResourceActions,
} from "./consumer-ticket-resource.js";
import type { HttpTransport } from "./transport.js";

/** The four ordinary operations on the same consumer Ticket resource. */
export class ConsumerTickets implements TicketClient {
  private readonly application: ConsumerTicketApplicationActions;
  private readonly resource: ConsumerTicketResourceActions;

  /**
   * Bind the consumer Ticket API to the client's authenticated transport.
   * @param http - The existing Hitchlet transport.
   */
  public constructor(http: HttpTransport) {
    this.application = consumerTicketApplication(http);
    this.resource = consumerTicketResource(http);
  }

  /**
   * Submit the original resource application.
   * @param request - The requested resources and lease preference.
   * @param options - An optional durable request key and persistence callback.
   * @returns The Ticket that was created or previously accepted.
   */
  public async acquire(
    request: AcquireRequest,
    options: ConsumerTicketWriteOptions<PreparedConsumerAcquireCommand> = {},
  ): Promise<ConsumerAcquireReceipt> {
    return this.application.acquire(request, options);
  }

  /**
   * Read the durable decision for the original application key without changing state.
   * @param prepared - Original prepared application persisted before submission.
   * @returns Accepted with the original Ticket, rejected, closed, or unknown when absent.
   */
  public async lookupAcquire(
    prepared: PreparedConsumerAcquireCommand,
  ): Promise<AcquireDecision> {
    return this.application.lookupAcquire(prepared);
  }

  /**
   * Seal an undecided original application key as closed or read its original decision.
   * @param prepared - Original prepared application persisted before submission.
   * @returns Accepted with the original Ticket, the original rejection, or the terminal closure.
   */
  public async withdrawAcquire(
    prepared: PreparedConsumerAcquireCommand,
  ): Promise<AcquireDecision> {
    return this.application.withdrawAcquire(prepared);
  }

  /**
   * Read the progress of the original Ticket.
   * @param ticketId - The original Ticket ID.
   * @returns The current progress and verified handover information.
   */
  public get(ticketId: Id): Promise<ConsumerTicketView> {
    return this.resource.get(ticketId);
  }

  /**
   * Authorize Hitchlet to end the original Ticket and reclaim the environment.
   * @param ticketId - The original Ticket ID.
   * @param options - An optional durable request key and persistence callback.
   * @returns The current Ticket after the end request.
   */
  public async end(
    ticketId: Id,
    options: ConsumerTicketWriteOptions<PreparedConsumerEndCommand> = {},
  ): Promise<ConsumerTicketView> {
    return this.resource.end(ticketId, options);
  }

  /**
   * List the Tickets owned by the current consumer.
   * @param query - Pagination and optional filters.
   * @returns A page of Tickets and the next cursor.
   */
  public list(
    query: TicketListQuery = {},
  ): Promise<CursorPage<ConsumerTicketSummary>> {
    return this.resource.list(query);
  }
}
