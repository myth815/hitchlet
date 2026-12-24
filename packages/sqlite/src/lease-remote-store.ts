import {
  DesktopPackSchema,
  type DesktopPack,
  type LeaseDesktopProtocol,
} from "@hitchlet/contracts";
import type {
  LeaseRemoteBinding,
  LeaseRemoteCleanupPage,
  LeaseRemoteStore,
} from "@hitchlet/lease-remote";
import type { Storage } from "./index.js";

type StoredLeaseRemoteBinding = Readonly<{
  lease_id: string;
  generation: bigint | number;
  protocol: LeaseDesktopProtocol;
  allocation_id: string;
  state: LeaseRemoteBinding["state"];
  secret_ref: string;
  username: string | null;
  fingerprint: string | null;
  issue: string | null;
  desktop: DesktopPack | null;
}>;

type ReleasedLeaseRemoteBinding = StoredLeaseRemoteBinding & {
  cleanup_status: string;
  cleanup_cursor: bigint | number;
  cleanup_end: bigint | number;
};

export class SQLiteLeaseRemoteStore implements LeaseRemoteStore {
  constructor(private readonly db: Storage) {}
  async allocation(
    leaseId: string,
    generation: number,
  ): Promise<string | undefined> {
    return (
      await this.db.get<{ allocation_id: string }>(
        "SELECT allocation_id FROM leases WHERE id=? AND generation=?",
        [leaseId, generation],
      )
    )?.allocation_id;
  }
  async list(
    leaseId: string,
    generation: number,
  ): Promise<readonly LeaseRemoteBinding[]> {
    const rows = await this.db.all<StoredLeaseRemoteBinding>(
      "SELECT * FROM lease_remote_services WHERE lease_id=? AND generation=?",
      [leaseId, generation],
    );
    return rows.map(binding);
  }
  async add(
    leaseId: string,
    generation: number,
    protocol: LeaseDesktopProtocol,
    allocationId: string,
    secretRef: string,
    desktop: DesktopPack | null,
  ): Promise<boolean> {
    const write = await this.db.run(
      `INSERT INTO lease_remote_services(lease_id,generation,protocol,allocation_id,state,secret_ref,desktop)
       SELECT l.id,l.generation,?,l.allocation_id,'opening',?,? FROM leases l JOIN tickets t ON t.id=l.ticket_id
       JOIN allocations a ON a.id=l.allocation_id AND a.generation=l.generation
       WHERE l.id=? AND l.generation=? AND l.allocation_id=? AND l.state='active' AND l.claimed_at_ms IS NOT NULL
         AND t.phase='ready' AND a.desired_state='present' AND l.expires_at_ms>CAST(unixepoch('subsec')*1000 AS INTEGER)
       ON CONFLICT(lease_id,generation,protocol) DO NOTHING`,
      [protocol, secretRef, desktop, leaseId, generation, allocationId],
    );
    return write.changes === 1n;
  }
  async update(
    binding: LeaseRemoteBinding,
    state: LeaseRemoteBinding["state"],
    issue: string | null,
    username: string | null = binding.username,
    fingerprint: string | null = binding.fingerprint,
  ): Promise<void> {
    await this.db.run(
      "UPDATE lease_remote_services SET state=?,issue=?,username=?,fingerprint=? WHERE lease_id=? AND generation=? AND protocol=? AND secret_ref=?",
      [
        state,
        issue,
        username,
        fingerprint,
        binding.leaseId,
        binding.generation,
        binding.protocol,
        binding.secretRef,
      ],
    );
  }
  async remove(binding: LeaseRemoteBinding): Promise<void> {
    await this.db.run(
      "DELETE FROM lease_remote_services WHERE lease_id=? AND generation=? AND protocol=? AND secret_ref=?",
      [
        binding.leaseId,
        binding.generation,
        binding.protocol,
        binding.secretRef,
      ],
    );
  }
  async released(cursor?: string): Promise<LeaseRemoteCleanupPage> {
    const scan =
      cursor === undefined
        ? { after: 0n, through: null }
        : decodeCursor(cursor);
    const rows = await this.db.all<ReleasedLeaseRemoteBinding>(
      `SELECT s.*,a.cleanup_status,s.rowid AS cleanup_cursor,
              COALESCE(?, (SELECT MAX(rowid) FROM lease_remote_services)) AS cleanup_end
       FROM lease_remote_services s
       JOIN leases l ON l.id=s.lease_id JOIN tickets t ON t.id=l.ticket_id
       JOIN allocations a ON a.id=s.allocation_id
       WHERE s.rowid>? AND (? IS NULL OR s.rowid<=?) AND
             (a.cleanup_status='complete' OR l.generation<>s.generation OR
              s.state IN ('closing','opening') OR t.phase IN ('releasing','released') OR l.state IN ('revoking','revoked'))
       ORDER BY s.rowid LIMIT 24`,
      [scan.through, scan.after, scan.through, scan.through],
    );
    const items = rows.map((row) => ({
      ...binding(row),
      allocationCleaned: row.cleanup_status === "complete",
    }));
    const last = rows.at(-1);
    if (last === undefined) return { items };
    const after = BigInt(last.cleanup_cursor);
    const through = BigInt(last.cleanup_end);
    return after < through
      ? { items, next: encodeCursor(after, through) }
      : { items };
  }
}

function binding(row: StoredLeaseRemoteBinding): LeaseRemoteBinding {
  return {
    leaseId: row.lease_id,
    generation: Number(row.generation),
    protocol: row.protocol,
    allocationId: row.allocation_id,
    state: row.state,
    secretRef: row.secret_ref,
    username: row.username,
    fingerprint: row.fingerprint,
    issue: row.issue,
    desktop: row.desktop === null ? null : DesktopPackSchema.parse(row.desktop),
  };
}

function encodeCursor(after: bigint, through: bigint): string {
  return JSON.stringify({
    after: after.toString(10),
    through: through.toString(10),
  });
}

function decodeCursor(cursor: string): {
  after: bigint;
  through: bigint;
} {
  try {
    const value: unknown = JSON.parse(cursor);
    if (typeof value !== "object" || value === null) {
      throw new RangeError("Invalid lease remote cleanup cursor");
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.after !== "string" ||
      typeof record.through !== "string" ||
      !/^\d+$/.test(record.after) ||
      !/^\d+$/.test(record.through)
    ) {
      throw new RangeError("Invalid lease remote cleanup cursor");
    }
    return {
      after: BigInt(record.after),
      through: BigInt(record.through),
    };
  } catch {
    throw new RangeError("Invalid lease remote cleanup cursor");
  }
}
