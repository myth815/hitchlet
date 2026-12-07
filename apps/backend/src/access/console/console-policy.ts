import {
  effectiveLeaseAccessExpiry,
  isLeaseAccessible,
} from "@hitchlet/access";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";
import type {
  ConsoleLeaseReadPort,
  LeaseAccessContext,
} from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { conflict, notFound } from "../../common/application-error.js";

/** Reads and validates the currently assigned Hyper-V console identity. */
export async function readConsoleLease(
  reader: ConsoleLeaseReadPort,
  consumerId: string,
  ticketId: string,
  generation: number,
  now: () => number,
  usage: LeaseUsagePort,
): Promise<{
  readonly identity: VmAllocationIdentity;
  readonly expires: number;
}> {
  const lease: LeaseAccessContext | undefined =
    await reader.readLeaseAccessContext(ticketId, consumerId);
  if (!lease) throw notFound();
  if (lease.executionMode !== "hyperv")
    throw conflict("execution_mode_unsupported");
  if (!isLeaseAccessible(lease.facts, generation, now(), usage))
    throw conflict("lease_not_accessible");
  const identity: VmAllocationIdentity | undefined =
    await reader.readConsoleIdentity(ticketId, consumerId);
  if (!identity) throw conflict("access_material_unavailable");
  if (identity.generation !== generation || identity.purpose !== "tenant")
    throw conflict("lease_not_accessible");
  return { identity, expires: effectiveLeaseAccessExpiry(lease.facts) };
}
