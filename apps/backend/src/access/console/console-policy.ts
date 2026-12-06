import { isLeaseAccessible } from "@hitchlet/access";
import {
  vmAllocationIdentitySchema,
  type VmAllocationIdentity,
} from "@hitchlet/contracts/internal";
import type { Storage } from "../../persistence/index.js";
import { conflict, notFound } from "../../common/application-error.js";
import { readLeaseAccessContext } from "../storage/lease-access-reader.js";
import { toLeaseAccessFacts } from "../storage/lease-access-facts.js";

/** Reads and validates the currently assigned Hyper-V console identity. */
export async function readConsoleLease(
  storage: Storage,
  consumerId: string,
  ticketId: string,
  generation: number,
  now: () => number = Date.now,
): Promise<{
  readonly identity: VmAllocationIdentity;
  readonly expires: number;
}> {
  const row = await readLeaseAccessContext(storage, ticketId, consumerId);
  if (!row) throw notFound();
  if (row.execution_mode !== "hyperv")
    throw conflict("execution_mode_unsupported");
  const facts = toLeaseAccessFacts(row);
  if (!isLeaseAccessible(facts, generation, now()))
    throw conflict("lease_not_accessible");
  const resources = await storage.all<{ ownership_json: string }>(
    `SELECT r.ownership_json FROM managed_resources r JOIN allocations a ON a.id=r.allocation_id
       JOIN leases l ON l.allocation_id=a.id JOIN tickets t ON t.id=l.ticket_id
       WHERE t.id=? AND t.consumer_id=? AND r.kind='vm' AND r.ownership='owned' AND r.observed_state='present'
       AND r.generation=l.generation AND r.generation=a.generation AND a.desired_state='present'`,
    [ticketId, consumerId],
  );
  if (resources.length !== 1) throw conflict("access_material_unavailable");
  const owner = JSON.parse(resources[0]!.ownership_json) as Record<
    string,
    unknown
  >;
  const identity = vmAllocationIdentitySchema.parse(
    Object.fromEntries(
      Object.keys(vmAllocationIdentitySchema.shape).map((key) => [
        key,
        owner[key],
      ]),
    ),
  );
  if (identity.generation !== generation || identity.purpose !== "tenant")
    throw conflict("lease_not_accessible");
  return { identity, expires: facts.expiresAtMs };
}
