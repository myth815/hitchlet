import {
  PreparedConsumerAcquireCommandSchema,
  PreparedConsumerEndCommandSchema,
  PreparedStorageCommandSchema,
  PreparedTicketAccessSchema,
  type PreparedConsumerAcquireCommand,
  type PreparedConsumerEndCommand,
  type PreparedStorageCommand,
  type PreparedTicketAccess,
} from "@hitchlet/sdk";

/** Persist commands before the original browser request is sent. */
export type BrowserTicketCommand =
  | PreparedConsumerAcquireCommand
  | PreparedConsumerEndCommand
  | PreparedTicketAccess;

const PREFIX = "hitchlet.prepared.v1.";
const MAX_COMMANDS = 8;

export interface SavedCommand {
  // Untrusted until validated against the shared command schema during recovery.
  readonly command: unknown;
  readonly savedAt: string;
}

export interface PreparedCommandHint {
  readonly kind: BrowserTicketCommand["kind"] | null;
  readonly idempotencyKey: string | null;
  readonly ticketId: string | null;
}

/**
 * Recognizes a saved command the current SDK can repeat.
 * @param command - Untrusted data from session storage.
 * @returns The original command when its protocol is still supported.
 */
export function decodePrepared(
  command: unknown,
): BrowserTicketCommand | undefined {
  const acquire = PreparedConsumerAcquireCommandSchema.safeParse(command);
  if (acquire.success) return acquire.data;
  const end = PreparedConsumerEndCommandSchema.safeParse(command);
  if (end.success) return end.data;
  const access = PreparedTicketAccessSchema.safeParse(command);
  return access.success ? access.data : undefined;
}

export function preparedHint(command: unknown): PreparedCommandHint {
  if (typeof command !== "object" || command === null)
    return { kind: null, idempotencyKey: null, ticketId: null };
  const candidate = command as Record<string, unknown>;
  const kind = candidate.kind;
  const validKind = kind === "acquire" || kind === "end" || kind === "access";
  return {
    kind: validKind ? kind : null,
    idempotencyKey:
      typeof candidate.idempotencyKey === "string"
        ? candidate.idempotencyKey
        : null,
    ticketId:
      typeof candidate.ticketId === "string" ? candidate.ticketId : null,
  };
}

function key(consumerId: string) {
  return `${PREFIX}${consumerId}`;
}

export function readPrepared(consumerId: string): readonly SavedCommand[] {
  try {
    const parsed: unknown = JSON.parse(
      sessionStorage.getItem(key(consumerId)) ?? "[]",
    );
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedCommand =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Partial<SavedCommand>).savedAt === "string" &&
        "command" in item,
    );
  } catch {
    return [];
  }
}

export function savePrepared(
  consumerId: string,
  command: BrowserTicketCommand,
) {
  const existing = readPrepared(consumerId);
  const current = existing.filter(
    (item) =>
      preparedHint(item.command).idempotencyKey !== command.idempotencyKey,
  );
  if (
    current.filter((item) => decodePrepared(item.command) !== undefined)
      .length >= MAX_COMMANDS
  )
    throw new Error(
      "待恢复操作已达 8 条上限，请先恢复或确认旧请求结果。新请求未发送。",
    );
  sessionStorage.setItem(
    key(consumerId),
    JSON.stringify([
      { command, savedAt: new Date().toISOString() },
      ...current,
    ]),
  );
}

export function forgetPrepared(consumerId: string, idempotencyKey: string) {
  const next = readPrepared(consumerId).filter(
    (item) => preparedHint(item.command).idempotencyKey !== idempotencyKey,
  );
  sessionStorage.setItem(key(consumerId), JSON.stringify(next));
}

function storageKey(consumerId: string) {
  return `hitchlet.storage.prepared.v1.${consumerId}`;
}

export function readPreparedStorage(
  consumerId: string,
): readonly PreparedStorageCommand[] {
  try {
    const entries: unknown = JSON.parse(
      sessionStorage.getItem(storageKey(consumerId)) ?? "[]",
    );
    if (!Array.isArray(entries)) return [];
    return entries.flatMap((entry: unknown) => {
      const parsed = PreparedStorageCommandSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

export function savePreparedStorage(
  consumerId: string,
  command: PreparedStorageCommand,
) {
  const validated = PreparedStorageCommandSchema.parse(command);
  const current = readPreparedStorage(consumerId);
  if (
    current.some(
      ({ targetId, idempotencyKey }) =>
        targetId === command.targetId &&
        idempotencyKey !== command.idempotencyKey,
    )
  )
    throw new Error("此保存点已有一条待恢复的操作。");
  sessionStorage.setItem(
    storageKey(consumerId),
    JSON.stringify([
      validated,
      ...current.filter(
        ({ idempotencyKey }) => idempotencyKey !== command.idempotencyKey,
      ),
    ]),
  );
}

export function forgetPreparedStorage(
  consumerId: string,
  idempotencyKey: string,
) {
  sessionStorage.setItem(
    storageKey(consumerId),
    JSON.stringify(
      readPreparedStorage(consumerId).filter(
        (entry) => entry.idempotencyKey !== idempotencyKey,
      ),
    ),
  );
}
