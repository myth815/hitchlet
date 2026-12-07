/**
 * Checks that each direct child has physically returned and been settled in Foundation.
 * @param parent - Trusted SQL expression holding the parent Ticket identity.
 * @returns A correlated predicate suitable for eligibility reads and guarded writes.
 */
export function childReturnsSettledSql(parent: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM hitchlet_ticket_relations child
    JOIN tickets c ON c.id=child.ticket_id
    LEFT JOIN foundation_ticket_ledgers ledger ON ledger.id=child.root_ticket_id
    WHERE child.parent_ticket_id=${parent}
      AND (c.phase<>'released' OR NOT EXISTS (
        SELECT 1 FROM json_each(ledger.snapshot_json,'$.tickets') state
        WHERE json_extract(state.value,'$.id')=child.ticket_id
          AND json_extract(state.value,'$.status')='settled'
      ))
  )`;
}
