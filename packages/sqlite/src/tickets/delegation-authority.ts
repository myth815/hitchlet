/**
 * Reads the live delegation ceiling for a Ticket from its immutable grant and original ancestors.
 * @param ticketIdSql - Trusted adapter expression for the Ticket identity.
 * @returns A scalar SQL expression giving NULL for a root or the current authority cutoff for a child.
 * @remarks Closed, unclaimed or missing ancestors make continued use unavailable. Only an existing child relation initiates the walk.
 */
export function delegatedAuthorityUntilSql(ticketIdSql: string): string {
  return `(
    SELECT MIN(grant_row.authority_until_ms, (
      WITH RECURSIVE ancestors(ticket_id) AS (
        SELECT grant_row.parent_ticket_id
        UNION
        SELECT ancestor_link.parent_ticket_id
          FROM ancestors ancestor
          JOIN hitchlet_ticket_relations ancestor_link ON ancestor_link.ticket_id=ancestor.ticket_id
      )
      SELECT COALESCE(MIN(CASE
        WHEN parent.phase='ready' AND parent_lease.state='active' AND parent_lease.claimed_at_ms IS NOT NULL
          THEN COALESCE(parent_lease.expires_at_ms,0)
        ELSE 0 END),0)
        FROM ancestors ancestor
        LEFT JOIN tickets parent ON parent.id=ancestor.ticket_id
        LEFT JOIN leases parent_lease ON parent_lease.ticket_id=ancestor.ticket_id
    ))
      FROM hitchlet_ticket_relations grant_row
     WHERE grant_row.ticket_id=${ticketIdSql}
  )`;
}
