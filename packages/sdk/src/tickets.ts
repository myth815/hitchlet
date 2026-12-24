import type {
  AccessGrant,
  CleanupProofQuery,
  ConsoleCommand,
  ConsumerTicketView,
  ExactToolPackUnmountReceipt,
  ExactToolPackUnmountRequest,
  Id,
  LeaseMemoryExpansionReceipt,
  LeaseMemoryExpansionRequest,
  PreparedTicketAccess,
  ReadyInventoryQuery,
  TicketAccessOptions,
  TicketCapabilityClient,
  TicketCleanupProof,
  TicketEvidenceClient,
  TicketReadyInventory,
  ToolPackMountReceipt,
  ToolPackMountRequest,
  ToolPackUnmountReceipt,
  ToolPackUnmountRequest,
} from "@hitchlet/contracts/public";
import { ticketAccess, type TicketAccessActions } from "./ticket-access.js";
import { ticketConsole, type TicketConsoleActions } from "./ticket-console.js";
import {
  ticketEvidence,
  type TicketEvidenceActions,
} from "./ticket-evidence.js";
import { ticketMemory, type TicketMemoryActions } from "./ticket-memory.js";
import { ticketTools, type TicketToolsActions } from "./ticket-tools.js";
import type { HttpTransport } from "./transport.js";

/** Public operations on an already assigned environment and its fulfillment evidence. */
export class TicketCapabilities
  implements TicketCapabilityClient, TicketEvidenceClient
{
  private readonly access: TicketAccessActions;
  private readonly evidence: TicketEvidenceActions;
  private readonly tools: TicketToolsActions;
  private readonly consoleActions: TicketConsoleActions;
  private readonly memory: TicketMemoryActions;

  /**
   * Compose the capability actions around the shared transport and Ticket reader.
   * @param http - The existing Hitchlet transport.
   * @param readTicket - Authenticated reader for the original Ticket.
   */
  constructor(
    http: HttpTransport,
    readTicket: (ticketId: Id) => Promise<ConsumerTicketView>,
  ) {
    this.access = ticketAccess(http, readTicket);
    this.evidence = ticketEvidence(http);
    this.tools = ticketTools(http);
    this.consoleActions = ticketConsole(http);
    this.memory = ticketMemory(http);
  }

  async prepareConsoleCredentials(
    ticketId: Id,
    generation: number,
    options: { idempotencyKey: string },
  ) {
    return this.consoleActions.prepareConsoleCredentials(
      ticketId,
      generation,
      options,
    );
  }
  async getConsoleCredentials(ticketId: Id, generation: number) {
    return this.consoleActions.getConsoleCredentials(ticketId, generation);
  }
  async console(ticketId: Id, command: ConsoleCommand) {
    return this.consoleActions.console(ticketId, command);
  }

  /** Own active lease only; no command key, lifecycle mutation or native side effect. */
  async readyInventory(
    ticketId: Id,
    query: ReadyInventoryQuery,
  ): Promise<TicketReadyInventory> {
    return this.evidence.readyInventory(ticketId, query);
  }

  /** Read only the authenticated owner's completed cleanup evidence. Not a
   * release, retry, stop acknowledgement or a whole-scope write-safety proof. */
  async cleanupProof(
    ticketId: Id,
    query: CleanupProofQuery,
  ): Promise<TicketCleanupProof> {
    return this.evidence.cleanupProof(ticketId, query);
  }

  /**
   * Mounts the selected registered package within the original Lease.
   * @param ticketId - Original Ticket identity.
   * @param toolId - Registered package name.
   * @param request - Original Lease and generation.
   * @param options - Durable mount replay key.
   * @returns Verified read-only attachment for the requested subject.
   */
  async mountToolPack(
    ticketId: Id,
    toolId: string,
    request: ToolPackMountRequest,
    options: { readonly idempotencyKey: string },
  ): Promise<ToolPackMountReceipt> {
    return this.tools.mountToolPack(ticketId, toolId, request, options);
  }

  /** Grows the leased memory without replacing the workload. */
  async expandMemory(
    ticketId: Id,
    request: LeaseMemoryExpansionRequest,
  ): Promise<LeaseMemoryExpansionReceipt> {
    return this.memory.expandMemory(ticketId, request);
  }

  unmountToolPack(
    ticketId: Id,
    toolId: string,
    request: ToolPackUnmountRequest,
    options: { readonly idempotencyKey: string },
  ): Promise<ToolPackUnmountReceipt>;
  unmountToolPack(
    ticketId: Id,
    toolId: string,
    request: ExactToolPackUnmountRequest,
  ): Promise<ExactToolPackUnmountReceipt>;
  async unmountToolPack(
    ticketId: Id,
    toolId: string,
    request: ToolPackUnmountRequest | ExactToolPackUnmountRequest,
    options?: { readonly idempotencyKey: string },
  ): Promise<ToolPackUnmountReceipt | ExactToolPackUnmountReceipt> {
    return this.tools.unmountToolPack(ticketId, toolId, request, options);
  }

  /**
   * Issues access to the consumer's current environment.
   * @param ticketId - Original Ticket to access.
   * @param options - Stable key and optional durable command persistence.
   * @returns Short-lived access material for the original generation.
   */
  async getAccess(
    ticketId: Id,
    options: TicketAccessOptions = {},
  ): Promise<AccessGrant> {
    return this.access.getAccess(ticketId, options);
  }

  /**
   * Replays an access command using the originally persisted generation and key.
   * @param command - Durable access intent.
   * @returns Short-lived access material for that request.
   */
  async resumeAccess(command: PreparedTicketAccess): Promise<AccessGrant> {
    return this.access.resumeAccess(command);
  }
}
