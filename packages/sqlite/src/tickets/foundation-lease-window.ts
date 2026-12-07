import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { delegatedAuthorityUntilSql } from "./delegation-authority.js";

/**
 * Rechecks a pending renewal's lease and decision windows using one SQLite clock reading under the write lock.
 *
 * The original lease update still checks the resource, permission and revision conditions.
 * The claim-by deadline applies only to an initial claim.
 * @param renewalId - Pending renewal being confirmed.
 * @param reportedRenewUntilMs - Latest renewal deadline in the receipt being committed.
 * @returns A no-op compare-and-swap that fails if the lease or decision window has closed.
 */
export function renewalDeadlineFence(renewalId: string, reportedRenewUntilMs: number): Statement
{
    return {
        kind: "run",
        sql: `WITH database_clock(now_ms) AS MATERIALIZED (
            SELECT ${sqliteCurrentTimeMs}
        )
        UPDATE lease_renewals AS r SET updated_at_ms=r.updated_at_ms
        WHERE r.id=? AND r.state='pending' AND EXISTS (
            SELECT 1 FROM leases l CROSS JOIN database_clock c
            WHERE l.id=r.lease_id
                AND l.expires_at_ms>c.now_ms
                AND (r.is_initial_claim=0 OR l.claim_by_ms>c.now_ms)
                AND l.renew_until_ms>c.now_ms
                AND r.decision_deadline_ms>c.now_ms
                AND r.proposed_expires_at_ms>c.now_ms
                AND r.proposed_expires_at_ms<=l.renew_until_ms
                AND MAX(r.proposed_expires_at_ms,?)<=MIN(l.renew_until_ms,COALESCE(${delegatedAuthorityUntilSql("l.ticket_id")},l.renew_until_ms))
        )`,
        params: [renewalId, reportedRenewUntilMs],
        expectChanges: 1,
    };
}
