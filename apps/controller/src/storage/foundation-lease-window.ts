import type { Statement } from "./protocol.js";

/**
 * Rechecks the physical first-claim deadlines using one SQLite clock reading under the write lock.
 *
 * The original lease update still checks the resource, permission and revision conditions.
 * @param renewalId - Pending first claim being confirmed alongside the resource contract.
 * @returns A no-op compare-and-swap that fails if the first-claim window has closed.
 */
export function initialClaimDeadlineFence(renewalId: string): Statement
{
    return {
        kind: "run",
        sql: `WITH database_clock(now_ms) AS MATERIALIZED (
            SELECT CAST(strftime('%s','now') AS INTEGER) * 1000
                + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
        )
        UPDATE lease_renewals AS r SET updated_at_ms=r.updated_at_ms
        WHERE r.id=? AND r.state='pending' AND r.is_initial_claim=1 AND EXISTS (
            SELECT 1 FROM leases l CROSS JOIN database_clock c
            WHERE l.id=r.lease_id
                AND l.expires_at_ms>c.now_ms AND l.claim_by_ms>c.now_ms
                AND l.renew_until_ms>c.now_ms
                AND r.decision_deadline_ms>c.now_ms
                AND r.proposed_expires_at_ms>c.now_ms
                AND r.proposed_expires_at_ms<=l.renew_until_ms
        )`,
        params: [renewalId],
        expectChanges: 1,
    };
}
