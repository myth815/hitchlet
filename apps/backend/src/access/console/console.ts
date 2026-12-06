import {
  ConsoleCommandSchema,
  ConsoleResultSchema,
  type ConsoleCommand,
} from "@hitchlet/contracts";
import { isLeaseAccessible, rgb565Png } from "@hitchlet/access";
import { toLeaseAccessFacts } from "../storage/lease-access-facts.js";
import {
  hyperVConsoleResultSchema,
  type HyperVConsoleRequest,
} from "@hitchlet/contracts/internal";
import type { Storage } from "../../persistence/index.js";
import { readLeaseAccessContext } from "../storage/lease-access-reader.js";
import { conflict } from "../../common/application-error.js";
import { readConsoleLease } from "./console-policy.js";
export { readConsoleLease } from "./console-policy.js";
export type ConsoleExecutor = (
  request: HyperVConsoleRequest,
) => Promise<unknown>;
/** No independent bearer or long-lived console session. Every operation is lease/owner scoped. */
export class ConsoleService {
  constructor(
    private readonly storage: Storage,
    private readonly execute: ConsoleExecutor,
    private readonly now = Date.now,
  ) {}
  async command(consumerId: string, ticketId: string, raw: ConsoleCommand) {
    const command = ConsoleCommandSchema.parse(raw);
    const { identity, expires } = await readConsoleLease(
      this.storage,
      consumerId,
      ticketId,
      command.generation,
      this.now,
    );
    const result = hyperVConsoleResultSchema.parse(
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
      throw conflict("access_material_unavailable");
    // Never return an image/access receipt after a release or expiry that raced the native read.
    const after = await readLeaseAccessContext(
      this.storage,
      ticketId,
      consumerId,
    );
    const facts = after && toLeaseAccessFacts(after);
    if (!facts || !isLeaseAccessible(facts, command.generation, this.now()))
      throw conflict("lease_not_accessible");
    return ConsoleResultSchema.parse({
      ticketId,
      generation: command.generation,
      commandId: command.commandId,
      expiresAt: new Date(facts.expiresAtMs).toISOString(),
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
