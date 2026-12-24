import type { DesktopPack, LeaseDesktopProtocol } from "@hitchlet/contracts";
import type { Storage } from "./index.js";

export type LeaseRemoteRow = {
  lease_id: string;
  generation: bigint;
  protocol: LeaseDesktopProtocol;
  allocation_id: string;
  state: "opening" | "ready" | "closing" | "unavailable";
  secret_ref: string;
  username: string | null;
  fingerprint: string | null;
  issue: string | null;
  desktop: DesktopPack | null;
};

export class SQLiteLeaseRemoteStore {
  constructor(private readonly db: Storage) {}
  async allocation(lease: string, generation: number) {
    return (
      await this.db.get<{ allocation_id: string }>(
        "SELECT allocation_id FROM leases WHERE id=? AND generation=?",
        [lease, generation],
      )
    )?.allocation_id;
  }
  list(lease: string, generation: number) {
    return this.db.all<LeaseRemoteRow>(
      "SELECT * FROM lease_remote_services WHERE lease_id=? AND generation=?",
      [lease, generation],
    );
  }
  async add(
    lease: string,
    generation: number,
    protocol: LeaseDesktopProtocol,
    allocation: string,
    secret: string,
    desktop: DesktopPack | null,
  ) {
    const write = await this.db.run(
      `INSERT INTO lease_remote_services(lease_id,generation,protocol,allocation_id,state,secret_ref,desktop)
       SELECT l.id,l.generation,?,l.allocation_id,'opening',?,? FROM leases l JOIN tickets t ON t.id=l.ticket_id
       JOIN allocations a ON a.id=l.allocation_id AND a.generation=l.generation
       WHERE l.id=? AND l.generation=? AND l.allocation_id=? AND l.state='active' AND l.claimed_at_ms IS NOT NULL
         AND t.phase='ready' AND a.desired_state='present' AND l.expires_at_ms>CAST(unixepoch('subsec')*1000 AS INTEGER)
       ON CONFLICT(lease_id,generation,protocol) DO NOTHING`,
      [protocol, secret, desktop, lease, generation, allocation],
    );
    return write.changes === 1n;
  }
  update(
    row: LeaseRemoteRow,
    state: LeaseRemoteRow["state"],
    issue: string | null,
    username: string | null = row.username,
    fingerprint: string | null = row.fingerprint,
  ) {
    return this.db.run(
      "UPDATE lease_remote_services SET state=?,issue=?,username=?,fingerprint=? WHERE lease_id=? AND generation=? AND protocol=? AND secret_ref=?",
      [
        state,
        issue,
        username,
        fingerprint,
        row.lease_id,
        row.generation,
        row.protocol,
        row.secret_ref,
      ],
    );
  }
  remove(row: LeaseRemoteRow) {
    return this.db.run(
      "DELETE FROM lease_remote_services WHERE lease_id=? AND generation=? AND protocol=? AND secret_ref=?",
      [row.lease_id, row.generation, row.protocol, row.secret_ref],
    );
  }
  released(after: bigint, through: bigint | null) {
    return this.db.all<
      LeaseRemoteRow & {
        cleanup_status: string;
        cleanup_cursor: bigint;
        cleanup_end: bigint;
      }
    >(
      `SELECT s.*,a.cleanup_status,s.rowid AS cleanup_cursor,
              COALESCE(?, (SELECT MAX(rowid) FROM lease_remote_services)) AS cleanup_end
       FROM lease_remote_services s
       JOIN leases l ON l.id=s.lease_id JOIN tickets t ON t.id=l.ticket_id
       JOIN allocations a ON a.id=s.allocation_id
       WHERE s.rowid>? AND (? IS NULL OR s.rowid<=?) AND
             (a.cleanup_status='complete' OR l.generation<>s.generation OR
              s.state IN ('closing','opening') OR t.phase IN ('releasing','released') OR l.state IN ('revoking','revoked'))
       ORDER BY s.rowid LIMIT 24`,
      [through, after, through, through],
    );
  }
}
