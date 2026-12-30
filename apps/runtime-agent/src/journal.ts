import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  RuntimeNetworkCommand,
  RuntimeNetworkResult,
} from "@hitchlet/contracts/internal";

type Entry = {
  hash: string;
  result?: RuntimeNetworkResult;
  notAfterMs?: number;
  allocationId?: string;
};
type Allocation = {
  generation: number;
  controlVersion: number;
  state: "active" | "revoked" | "removed";
  rulesetHash: string | null;
  isolatedProject?: {
    networkId: string;
    engineId: string;
    workloadId?: string;
    peerId?: string;
    stateId?: string;
    replacementId?: string;
    verified: boolean;
  };
  // A revoke tombstone alone does not prove this generation was never active.
  prestartRevoke?: {
    scopeHash: string;
    containerId: string;
    verified: boolean;
  };
  retainUntilMs?: number;
};
type JournalData = {
  controllerEpoch: number;
  commands: Record<string, Entry>;
  allocations: Record<string, Allocation>;
};

const empty = (): JournalData => ({
  controllerEpoch: 0,
  commands: {},
  allocations: {},
});

const DAY_MS = 86400000;
const COMMAND_RECEIPT_RETENTION_MS = 7 * DAY_MS;
const ALLOCATION_RETENTION_MS = 8 * DAY_MS;

function parseJournal(raw: unknown): JournalData {
  if (!raw || typeof raw !== "object") throw new Error("invalid journal");
  const value = raw as Partial<JournalData>;
  if (
    !Number.isSafeInteger(value.controllerEpoch) ||
    !value.commands ||
    !value.allocations ||
    typeof value.commands !== "object" ||
    typeof value.allocations !== "object"
  )
    throw new Error("invalid journal");
  return value as JournalData;
}

function pruneJournal(data: JournalData, now: number): void {
  for (const [id, entry] of Object.entries(data.commands))
    if (
      entry.result &&
      entry.result.status !== "unknown" &&
      entry.notAfterMs !== undefined &&
      entry.notAfterMs + COMMAND_RECEIPT_RETENTION_MS < now
    )
      delete data.commands[id];
  for (const [id, allocation] of Object.entries(data.allocations))
    if (
      allocation.state === "removed" &&
      allocation.retainUntilMs !== undefined &&
      allocation.retainUntilMs < now &&
      !Object.values(data.commands).some(
        (c) =>
          c.allocationId === id && (!c.result || c.result.status === "unknown"),
      )
    )
      delete data.allocations[id];
}

async function writeJournal(path: string, data: JournalData): Promise<void> {
  const temp = `${path}.tmp`;
  const file = await open(temp, "w", 0o600);
  try {
    await file.writeFile(JSON.stringify(data));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temp, path);
  // Windows does not support opening a directory handle with this fs API.
  // File fsync + rename still run; NTFS/power-loss durability is not qualified.
  if (process.platform === "win32") return;
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** A small fsync + rename journal, protected by the process-wide serial queue. */
export class FileJournal {
  private data: JournalData = empty();
  private ready: Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {
    this.ready = this.load();
  }

  async initialize(): Promise<void> {
    await this.ready;
  }

  async serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      await this.ready;
      return work();
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  get commandMap(): Record<string, Entry> {
    return this.data.commands;
  }
  get allocationMap(): Record<string, Allocation> {
    return this.data.allocations;
  }
  get epoch(): number {
    return this.data.controllerEpoch;
  }

  async save(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    this.prune(Date.now());
    await writeJournal(this.path, this.data);
  }

  setEpoch(epoch: number): void {
    this.data.controllerEpoch = epoch;
  }
  removeCommand(id: string): void {
    delete this.data.commands[id];
  }
  setCommand(id: string, entry: Entry): void {
    this.data.commands[id] = entry;
  }
  setAllocation(id: string, value: Allocation): void {
    this.data.allocations[id] = {
      ...value,
      retainUntilMs: Date.now() + ALLOCATION_RETENTION_MS,
    };
  }

  /** Completed command receipts outlive their deadlines by seven days.
   * Unknown commands and active/revoked allocation fences are never aged out. */
  prune(now: number): void {
    pruneJournal(this.data, now);
  }

  private async load(): Promise<void> {
    try {
      this.data = parseJournal(
        JSON.parse(await readFile(this.path, "utf8")) as unknown,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("Runtime Agent journal is invalid; refusing to start");
    }
  }
}

export type { Allocation as JournalAllocation, Entry as JournalEntry };
