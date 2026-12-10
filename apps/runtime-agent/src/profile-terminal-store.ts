import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  leaseProfileReplayWindowMs,
  RuntimeLeaseProfileV3ReceiptSchema,
} from "@hitchlet/contracts/lease-monitoring";

const persistedTerminal = z.object({
  clock: z.object({ wall: z.number(), monotonic: z.number() }),
  receipt: RuntimeLeaseProfileV3ReceiptSchema.extend({
    state: z.literal("off"),
    terminalId: z.uuid(),
  }),
  bootId: z.string().optional(),
  acknowledged: z.literal(true).optional(),
  expiresAt: z.number(),
  expiresWall: z.number(),
});

export type ProfileTerminalRecord = z.infer<typeof persistedTerminal>;

export function usesSavedMonotonicClock(
  receipt: ProfileTerminalRecord,
  monotonic: number,
  bootId?: string,
): boolean {
  return (
    (receipt.bootId === undefined || receipt.bootId === bootId) &&
    monotonic >= receipt.expiresAt - leaseProfileReplayWindowMs
  );
}

export function profileTerminalExpired(
  receipt: ProfileTerminalRecord,
  wall: number,
  monotonic: number,
  bootId?: string,
): boolean {
  return usesSavedMonotonicClock(receipt, monotonic, bootId)
    ? monotonic >= receipt.expiresAt
    : wall >= receipt.expiresWall;
}

/** Keeps terminal OOM evidence after Runtime restart and native resource cleanup. */
export class ProfileTerminalStore {
  private pending: Promise<unknown> = Promise.resolve();

  public constructor(private readonly directory: string) {}

  public async read(key: string): Promise<ProfileTerminalRecord | undefined> {
    return this.serialize(() => this.readPath(this.path(key)));
  }

  public write(key: string, reply: ProfileTerminalRecord): Promise<void> {
    return this.serialize(() => this.writeRecord(key, reply));
  }

  private async writeRecord(
    key: string,
    reply: ProfileTerminalRecord,
  ): Promise<void> {
    const target = this.path(key);
    const temporary = target + "." + randomUUID() + ".tmp";
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(reply));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, target);
      const directory = await open(this.directory, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }

  public remove(key: string): Promise<void> {
    return this.serialize(() => rm(this.path(key), { force: true }));
  }

  public prune(
    wall: number,
    monotonic: number,
    bootId?: string,
  ): Promise<void> {
    return this.serialize(() => this.pruneExpired(wall, monotonic, bootId));
  }

  private async pruneExpired(
    wall: number,
    monotonic: number,
    bootId?: string,
  ): Promise<void> {
    const files = await readdir(this.directory).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    for (const file of files) {
      const path = join(this.directory, file);
      if (/^[a-f0-9]{64}\.json$/u.test(file)) {
        const record = await this.readPath(path);
        if (record && profileTerminalExpired(record, wall, monotonic, bootId))
          await rm(path, { force: true });
      } else if (/^[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.tmp$/u.test(file)) {
        const temporary = await stat(path);
        if (temporary.mtimeMs < wall - leaseProfileReplayWindowMs)
          await rm(path, { force: true });
      }
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation, operation);
    this.pending = result.catch(() => undefined);
    return result;
  }

  private async readPath(
    path: string,
  ): Promise<ProfileTerminalRecord | undefined> {
    const source = await readFile(path, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    return source === undefined
      ? undefined
      : persistedTerminal.parse(JSON.parse(source));
  }

  private path(key: string): string {
    const name = createHash("sha256").update(key).digest("hex");
    return join(this.directory, name + ".json");
  }
}
