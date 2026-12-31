import { retainedVmStageClaimSql } from "../checkout-storage-stage-capacity.js";
/** Counts all unreleased tenant claims against the consumer budget. */
export const consumerUsage = (column: string) =>
  `(SELECT coalesce(sum(c.${column}),0) FROM capacity_claims c JOIN allocations a ON a.id=c.allocation_id JOIN tickets t ON t.id=a.ticket_id WHERE t.consumer_id=? AND a.purpose='tenant' AND c.state<>'released' AND NOT ${retainedVmStageClaimSql("c")})`;
