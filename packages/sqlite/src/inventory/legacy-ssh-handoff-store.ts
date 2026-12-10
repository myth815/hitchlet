import { z } from "zod";
import { HostManagedAccountSchema } from "@hitchlet/contracts/admin";
import type { Storage } from "../index.js";

const kind = "host.legacy_ssh_handoff";
const intent = z.object({
  legacyEnrollmentId: z.uuid(),
  deviceEnrollmentId: z.uuid(),
  grants: z
    .object({ keys: z.array(z.string()), refs: z.array(z.string()) })
    .optional(),
});

/** Claims the original enrollment's cleanup without reopening its access. */
export class SQLiteLegacySshHandoffStore {
  constructor(private readonly db: Storage) {}

  due(now: number) {
    return this.db.all<{ id: string }>(
      `SELECT o.id FROM operations o JOIN installations i ON i.singleton=1
        WHERE o.kind=? AND o.next_check_at_ms<=?
        AND (o.state='planned' OR (o.state='running' AND (o.locked_until_ms<=? OR o.controller_epoch<i.controller_epoch)))
        ORDER BY o.next_check_at_ms,o.id LIMIT 20`,
      [kind, now, now],
    );
  }

  async claim(id: string, owner: string, now: number) {
    const row = await this.db.get<{
      intent: string;
      identity: string;
      account: string;
      installationId: string;
      deviceRetired: bigint;
    }>(
      `UPDATE operations SET state='running',owner_token=?,locked_until_ms=?,
          controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
        WHERE id=? AND kind=? AND (state='planned' OR (state='running' AND
          (locked_until_ms<=? OR controller_epoch<(SELECT controller_epoch FROM installations WHERE singleton=1))))
        RETURNING intent_json AS intent,
          (SELECT host_identity FROM host_enrollments e WHERE e.id=json_extract(operations.intent_json,'$.legacyEnrollmentId')) AS identity,
          (SELECT json_extract(e.attachment_json,'$.account') FROM host_enrollments e WHERE e.id=json_extract(operations.intent_json,'$.legacyEnrollmentId')) AS account,
          (SELECT installation_id FROM installations WHERE singleton=1) AS installationId,
          EXISTS(SELECT 1 FROM host_retirements r
            WHERE r.enrollment_id=json_extract(operations.intent_json,'$.deviceEnrollmentId') AND r.retired_at_ms IS NOT NULL
              AND NOT EXISTS(SELECT 1 FROM allocations a WHERE a.machine_id=r.machine_id AND a.cleanup_status<>'complete')) AS deviceRetired`,
      [owner, now + 45_000, id, kind, now],
    );
    if (!row) return;
    return {
      ...intent.parse(JSON.parse(row.intent)),
      identity: row.identity,
      account: HostManagedAccountSchema.parse(JSON.parse(row.account)),
      installationId: row.installationId,
      deviceRetired: row.deviceRetired === 1n,
    };
  }

  async saveGrants(
    id: string,
    owner: string,
    grants: { keys: string[]; refs: string[] },
  ) {
    const saved = await this.db.run(
      `UPDATE operations SET intent_json=json_set(intent_json,'$.grants',json(?))
        WHERE id=? AND kind=? AND owner_token=? AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
      [JSON.stringify(grants), id, kind, owner],
    );
    return saved.changes === 1n;
  }

  async finish(
    id: string,
    owner: string,
    now: number,
    phase: "waiting" | "completed" | "preserved" | "manual_cleanup",
  ) {
    await this.db.run(
      `UPDATE operations SET state=?,owner_token=NULL,locked_until_ms=NULL,result_json=json_object('phase',?),
        updated_at_ms=?,next_check_at_ms=?,version=version+1
        WHERE id=? AND kind=? AND owner_token=? AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
      [
        phase === "waiting" ? "planned" : "succeeded",
        phase,
        now,
        now + 10_000,
        id,
        kind,
        owner,
      ],
    );
  }
}
