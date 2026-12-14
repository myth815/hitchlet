import {
  AccessGrantSchema,
  CleanupProofQuerySchema,
  ConsoleCommandSchema,
  ConsoleCredentialRequestSchema,
  ConsoleCredentialViewSchema,
  ConsoleResultSchema,
  PreparedTicketAccessSchema,
  ReadyInventoryQuerySchema,
  TicketCleanupProofSchema,
  TicketReadyInventorySchema,
  ExactToolPackUnmountRequestSchema,
  ExactToolPackUnmountReceiptSchema,
  LeaseMemoryExpansionRequestSchema,
  LeaseMemoryExpansionReceiptSchema,
  ToolPackIdSchema,
  ToolPackMountRequestSchema,
  ToolPackMountReceiptSchema,
  ToolPackUnmountReceiptSchema,
  ToolPackUnmountRequestSchema,
  type ConsoleCommand,
} from "@hitchlet/contracts";
import type {
  AccessGrant,
  CleanupProofQuery,
  ConsumerTicketView,
  Id,
  PreparedTicketAccess,
  ReadyInventoryQuery,
  TicketAccessOptions,
  TicketCapabilityClient,
  TicketCleanupProof,
  TicketEvidenceClient,
  TicketReadyInventory,
  ExactToolPackUnmountRequest,
  ExactToolPackUnmountReceipt,
  LeaseMemoryExpansionRequest,
  LeaseMemoryExpansionReceipt,
  ToolPackMountRequest,
  ToolPackMountReceipt,
  ToolPackUnmountReceipt,
  ToolPackUnmountRequest,
} from "@hitchlet/contracts/public";
import { freezeDeep, randomKey, readRequest } from "./request.js";
import { parseResponse } from "./response.js";
import { ComputeClientError, HttpTransport, queryString } from "./transport.js";

/** Public operations on an already assigned environment and its fulfillment evidence. */
export class TicketCapabilities
  implements TicketCapabilityClient, TicketEvidenceClient
{
  private readonly preparedAccess: Map<string, PreparedTicketAccess> = new Map<
    string,
    PreparedTicketAccess
  >();

  constructor(
    private readonly http: HttpTransport,
    private readonly readTicket: (ticketId: Id) => Promise<ConsumerTicketView>,
  ) {}

  async prepareConsoleCredentials(
    ticketId: Id,
    generation: number,
    options: { idempotencyKey: string },
  ) {
    const body = readRequest(ConsoleCredentialRequestSchema, { generation });
    return this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/console-credentials`,
      "POST",
      body,
      (v) => parseResponse(ConsoleCredentialViewSchema, v),
      { ticketId, key: options.idempotencyKey },
    );
  }
  async getConsoleCredentials(ticketId: Id, generation: number) {
    const checked = readRequest(ConsoleCredentialRequestSchema, { generation });
    return this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/console-credentials?generation=${checked.generation}`,
      "GET",
      undefined,
      (v) => parseResponse(ConsoleCredentialViewSchema, v),
      { ticketId },
    );
  }
  async console(ticketId: Id, command: ConsoleCommand) {
    const body = readRequest(ConsoleCommandSchema, command);
    return this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/console`,
      "POST",
      body,
      (v) => parseResponse(ConsoleResultSchema, v),
      { ticketId, key: body.commandId },
    );
  }

  /** Own active lease only; no command key, lifecycle mutation or native side effect. */
  async readyInventory(
    ticketId: Id,
    query: ReadyInventoryQuery,
  ): Promise<TicketReadyInventory> {
    const input = readRequest(ReadyInventoryQuerySchema, query);
    return this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/ready-inventory${queryString({ leaseId: input.leaseId, generation: input.generation, ...input.expected })}`,
      "GET",
      undefined,
      (value) => {
        const result = parseResponse(TicketReadyInventorySchema, value);
        const matches = {
          allocationId: result.allocationId,
          controlVersion: result.controlVersion,
          manifestId: result.manifest.id,
          manifestHash: result.manifest.hash,
        };
        if (
          result.ticketId !== ticketId ||
          result.leaseId !== input.leaseId ||
          result.generation !== input.generation ||
          Object.entries(input.expected ?? {}).some(
            ([key, value]) => matches[key as keyof typeof matches] !== value,
          )
        )
          throw new ComputeClientError({
            code: "INVALID_RESPONSE",
            message:
              "Ready inventory does not match the requested ticket, lease, generation or expected manifest.",
          });
        return result;
      },
      { ticketId },
    );
  }

  /** Read only the authenticated owner's completed cleanup evidence. Not a
   * release, retry, stop acknowledgement or a whole-scope write-safety proof. */
  async cleanupProof(
    ticketId: Id,
    query: CleanupProofQuery,
  ): Promise<TicketCleanupProof> {
    const input = readRequest(CleanupProofQuerySchema, query);
    return this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/cleanup-proof${queryString({ leaseId: input.leaseId, generation: input.generation, ...input.expected })}`,
      "GET",
      undefined,
      (value: unknown): TicketCleanupProof => {
        const result: TicketCleanupProof = parseResponse(
          TicketCleanupProofSchema,
          value,
        );
        const manifest =
          result.version === "1.0" ? result.manifest : result.cleanupManifest;
        const matches = {
          allocationId: result.allocationId,
          cleanupOperationId: result.cleanupOperationId,
          cleanupControlVersion: result.cleanupControlVersion,
          manifestId: manifest.id,
          manifestHash: manifest.hash,
        };
        if (
          result.ticketId !== ticketId ||
          result.leaseId !== input.leaseId ||
          result.generation !== input.generation ||
          Object.entries(input.expected ?? {}).some(
            ([key, expected]) =>
              matches[key as keyof typeof matches] !== expected,
          )
        ) {
          throw new ComputeClientError({
            code: "INVALID_RESPONSE",
            message:
              "Cleanup proof does not match the requested ticket, lease, generation or expected cleanup.",
            recovery: { ticketId },
          });
        }
        return result;
      },
      { ticketId },
    );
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
    const selected = readRequest(ToolPackIdSchema, toolId);
    const body = readRequest(ToolPackMountRequestSchema, request);
    const receipt = await this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/tool-packs/${encodeURIComponent(selected)}`,
      "POST",
      body,
      (value) => parseResponse(ToolPackMountReceiptSchema, value),
      { ticketId, key: options.idempotencyKey },
    );
    if (
      receipt.ticketId !== ticketId ||
      receipt.toolId !== selected ||
      receipt.leaseId !== body.leaseId ||
      receipt.generation !== body.generation
    ) {
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message:
          "Tool pack receipt does not match the requested Lease and package.",
      });
    }
    return receipt;
  }

  /** Grows the leased memory without replacing the workload. */
  async expandMemory(
    ticketId: Id,
    request: LeaseMemoryExpansionRequest,
  ): Promise<LeaseMemoryExpansionReceipt> {
    const input = readRequest(LeaseMemoryExpansionRequestSchema, request);
    const receipt = await this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/memory`,
      "PUT",
      input,
      (value) => parseResponse(LeaseMemoryExpansionReceiptSchema, value),
      { ticketId, key: randomKey() },
    );
    if (
      receipt.ticketId !== ticketId ||
      receipt.leaseId !== input.leaseId ||
      receipt.generation !== input.generation ||
      receipt.memoryMiB < input.memoryMiB
    ) {
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message: "Memory expansion receipt does not match the selected lease.",
        recovery: { ticketId },
      });
    }
    return receipt;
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
    if ("operationId" in request)
      return this.unmountExactToolPack(ticketId, toolId, request);
    if (!options)
      throw new ComputeClientError({
        code: "invalid_request",
        message: "The original unmount key is required.",
      });
    const selected = readRequest(ToolPackIdSchema, toolId);
    const body = readRequest(ToolPackUnmountRequestSchema, request);
    const receipt = await this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/tool-packs/${encodeURIComponent(selected)}`,
      "DELETE",
      body,
      (value) => parseResponse(ToolPackUnmountReceiptSchema, value),
      { ticketId, key: options.idempotencyKey },
    );
    if (
      receipt.ticketId !== ticketId ||
      receipt.toolId !== selected ||
      receipt.leaseId !== body.leaseId ||
      receipt.generation !== body.generation ||
      receipt.mountOperationId !== body.mountOperationId
    ) {
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message: "Tool unmount receipt does not match the original mount.",
      });
    }
    return receipt;
  }

  /** Detaches the exact mount identified by its receipt. */
  private async unmountExactToolPack(
    ticketId: Id,
    toolId: string,
    request: ExactToolPackUnmountRequest,
  ): Promise<ExactToolPackUnmountReceipt> {
    const selected = readRequest(ToolPackIdSchema, toolId);
    const body = readRequest(ExactToolPackUnmountRequestSchema, request);
    const query = new URLSearchParams({
      leaseId: body.leaseId,
      generation: String(body.generation),
      operationId: body.operationId,
    });
    const receipt = await this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/tool-packs/${encodeURIComponent(selected)}?${query}`,
      "DELETE",
      undefined,
      (value) => parseResponse(ExactToolPackUnmountReceiptSchema, value),
      { ticketId },
    );
    if (
      receipt.ticketId !== ticketId ||
      receipt.toolId !== selected ||
      receipt.leaseId !== body.leaseId ||
      receipt.generation !== body.generation ||
      receipt.operationId !== body.operationId
    ) {
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message: "Tool pack unmount receipt does not match the selected mount.",
        recovery: { ticketId },
      });
    }
    return receipt;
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
    const key: string = options.idempotencyKey ?? randomKey();
    const existing: PreparedTicketAccess | undefined =
      this.preparedAccess.get(key);
    if (existing) {
      this.assertMatchingAccess(existing, ticketId);
      return this.sendAccess(existing);
    }
    const current: ConsumerTicketView = await this.readTicket(ticketId);
    if (!current.lease)
      throw new ComputeClientError({
        code: "LEASE_NOT_FOUND",
        message: "Ticket has no lease to access.",
        recovery: { ticketId },
      });
    const command: PreparedTicketAccess = this.prepareAccess({
      schemaVersion: 1,
      kind: "access",
      idempotencyKey: key,
      ticketId,
      leaseId: current.lease.id,
      request: { generation: current.lease.generation },
    });
    try {
      await options.onPrepared?.(command);
    } catch (error: unknown) {
      throw new ComputeClientError({
        code: "PREPARED_COMMAND_SAVE_FAILED",
        message:
          "The prepared command was not sent because it could not be persisted.",
        retryable: true,
        recovery: { command, ticketId, idempotencyKey: key },
        cause: error,
      });
    }
    return this.resumeAccess(command);
  }

  /**
   * Replays an access command using the originally persisted generation and key.
   * @param command - Durable access intent.
   * @returns Short-lived access material for that request.
   */
  async resumeAccess(command: PreparedTicketAccess): Promise<AccessGrant> {
    const original: PreparedTicketAccess = this.prepareAccess(command);
    const existing: PreparedTicketAccess | undefined = this.preparedAccess.get(
      original.idempotencyKey,
    );
    if (existing) {
      this.assertMatchingAccess(
        existing,
        original.ticketId,
        original.request.generation,
        original.leaseId,
      );
      if (existing.leaseId !== undefined || original.leaseId === undefined)
        return this.sendAccess(existing);
    }
    this.preparedAccess.set(original.idempotencyKey, original);
    return this.sendAccess(original);
  }

  /**
   * Validates and freezes the original access command before exposing or sending it.
   * @param value - Command constructed by the SDK or restored by its caller.
   * @returns Immutable access intent for one Ticket generation.
   */
  private prepareAccess(value: unknown): PreparedTicketAccess {
    const parsed = PreparedTicketAccessSchema.safeParse(value);
    if (!parsed.success)
      throw new ComputeClientError({
        code: "INVALID_PREPARED_COMMAND",
        message: "The saved request is not an environment access command.",
        cause: parsed.error,
      });
    return freezeDeep(parsed.data);
  }

  /**
   * Prevents an existing key from being redirected to another Ticket or generation.
   * @param original - Existing assignment of the idempotency key.
   * @param ticketId - Ticket for this invocation.
   * @param generation - Original generation when replaying a fully formed command.
   * @param leaseId - Original Lease identity when supplied by a saved command.
   */
  private assertMatchingAccess(
    original: PreparedTicketAccess,
    ticketId: Id,
    generation?: number,
    leaseId?: Id,
  ): void {
    if (
      original.ticketId !== ticketId ||
      (generation !== undefined &&
        generation !== original.request.generation) ||
      (leaseId !== undefined &&
        original.leaseId !== undefined &&
        leaseId !== original.leaseId)
    )
      throw new ComputeClientError({
        code: "IDEMPOTENCY_KEY_CONFLICT",
        message:
          "This idempotency key is already bound to a different command.",
        recovery: {
          command: original,
          ticketId,
          idempotencyKey: original.idempotencyKey,
        },
      });
  }

  /**
   * Sends the immutable access request through the existing HTTP transport.
   * @param command - Current or restored durable access command.
   * @returns Access material returned by Hitchlet.
   */
  private sendAccess(command: PreparedTicketAccess): Promise<AccessGrant> {
    return this.http.request(
      `/v1/tickets/${encodeURIComponent(command.ticketId)}/access`,
      "POST",
      command.request,
      (value: unknown): AccessGrant => {
        const grant: AccessGrant = parseResponse(AccessGrantSchema, value);
        if (
          grant.ticketId !== command.ticketId ||
          grant.generation !== command.request.generation ||
          (command.leaseId !== undefined && grant.leaseId !== command.leaseId)
        ) {
          throw new ComputeClientError({
            code: "INVALID_RESPONSE",
            message:
              "The access grant does not match the original Ticket and Lease.",
            recovery: {
              command,
              ticketId: command.ticketId,
              idempotencyKey: command.idempotencyKey,
            },
          });
        }
        return grant;
      },
      { command, ticketId: command.ticketId, key: command.idempotencyKey },
    );
  }
}
