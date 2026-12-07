import {
  ConsoleCommandSchema,
  ConsoleResultSchema,
  type ConsoleCommand,
  type ConsoleResult,
} from "@hitchlet/contracts";
import {
  effectiveLeaseAccessExpiry,
  isLeaseAccessible,
} from "./lease-access.js";
import { rgb565Png } from "./rgb565-png.js";
import {
  hyperVConsoleResultSchema,
  type HyperVConsoleRequest,
} from "@hitchlet/contracts/internal";
import type {
  ConsoleLeaseReadPort,
  LeaseAccessFacts,
} from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { conflict } from "@hitchlet/contracts/application-errors";
import { readConsoleLease, type ConsoleLeaseBinding } from "./console-policy.js";
/**
 * Executes a single scoped native console action.
 * @param request - Native console action bound to the active lease.
 * @returns Receipt to validate before responding to the consumer.
 */
export type ConsoleExecutor = (
  request: HyperVConsoleRequest,
) => Promise<unknown>;
/** No independent bearer or long-lived console session. Every operation is lease/owner scoped. */
export class ConsoleService
{
  /**
   * Configures lease-scoped console access.
   * @param leases - Lease and native identity reader.
   * @param execute - Native Provider action port.
   * @param usage - Lease's active-use policy.
   * @param now - Controller clock in Unix milliseconds.
   */
  public constructor(
    private readonly leases: ConsoleLeaseReadPort,
    private readonly execute: ConsoleExecutor,
    private readonly usage: LeaseUsagePort,
    private readonly now: () => number = Date.now,
  )
  {}

  /**
   * Executes an action and confirms access is still valid before returning the receipt.
   * @param consumerId - Consumer requesting the action.
   * @param ticketId - Ticket owning the console.
   * @param raw - Command and expected allocation generation.
   * @returns Lease-scoped result without an independent console session.
   */
  public async command(consumerId: string, ticketId: string, raw: ConsoleCommand): Promise<ConsoleResult>
  {
    const command: ConsoleCommand = ConsoleCommandSchema.parse(raw);
    const { identity, expires }: ConsoleLeaseBinding = await readConsoleLease(
      this.leases,
      consumerId,
      ticketId,
      command.generation,
      this.now,
      this.usage,
    );
    const result: ReturnType<typeof hyperVConsoleResultSchema.parse> = hyperVConsoleResultSchema.parse(
      await this.execute({
        identity,
        commandId: command.commandId,
        expiresAt: new Date(expires).toISOString(),
        action: command.action,
      }),
    );
    if (
      JSON.stringify(result.identity) !== JSON.stringify(identity) ||
      result.commandId !== command.commandId
    )
    {
      throw conflict("access_material_unavailable");
    }
    // Never return an image/access receipt after a release or expiry that raced the native read.
    const facts: LeaseAccessFacts | undefined = (
      await this.leases.readLeaseAccessContext(ticketId, consumerId)
    )?.facts;
    if (
      !facts ||
      !isLeaseAccessible(facts, command.generation, this.now(), this.usage)
    )
    {
      throw conflict("lease_not_accessible");
    }
    return ConsoleResultSchema.parse({
      ticketId,
      generation: command.generation,
      commandId: command.commandId,
      expiresAt: new Date(effectiveLeaseAccessExpiry(facts)).toISOString(),
      protocol: "console",
      status: result.status,
      authentication: {
        kind: "existing_account_login_required",
        username: result.account,
      },
      ...(result.frame
        ? {
            frame: {
              width: result.frame.width,
              height: result.frame.height,
              mimeType: "image/png",
              dataBase64: rgb565Png(
                Buffer.from(result.frame.dataBase64, "base64"),
                result.frame.width,
                result.frame.height,
              ).toString("base64"),
            },
          }
        : {}),
    });
  }
}
