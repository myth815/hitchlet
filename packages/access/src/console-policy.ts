import {
  effectiveLeaseAccessExpiry,
  isLeaseAccessible,
} from "./lease-access.js";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";
import type {
  ConsoleLeaseReadPort,
  LeaseAccessContext,
} from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";

/** Native console identity and the expiry the Provider must enforce. */
export interface ConsoleLeaseBinding
{
  /** Verified native allocation identity. */
  readonly identity: VmAllocationIdentity;
  /** The Runtime created and manages the Windows workspace account. */
  readonly managedConsole: boolean;
  /** Last authorized millisecond timestamp for this access. */
  readonly expires: number;
}

/**
 * Reads and validates the currently assigned Hyper-V console identity.
 * @param reader - Lease and console identity facts.
 * @param consumerId - Consumer requesting access.
 * @param ticketId - Ticket owning the allocation.
 * @param generation - Requested allocation generation.
 * @param now - Controller clock in Unix milliseconds.
 * @param usage - Lease's active-use policy.
 * @returns Verified native identity and the bounded expiry.
 */
export async function readConsoleLease(
  reader: ConsoleLeaseReadPort,
  consumerId: string,
  ticketId: string,
  generation: number,
  now: () => number,
  usage: LeaseUsagePort,
): Promise<ConsoleLeaseBinding>
{
  const lease: LeaseAccessContext | undefined =
    await reader.readLeaseAccessContext(ticketId, consumerId);
  if (!lease)
  {
    throw notFound();
  }
  if (lease.executionMode !== "hyperv")
  {
    throw conflict("execution_mode_unsupported");
  }
  if (!isLeaseAccessible(lease.facts, generation, now(), usage))
  {
    throw conflict("lease_not_accessible");
  }
  const identity: VmAllocationIdentity | undefined =
    await reader.readConsoleIdentity(ticketId, consumerId);
  if (!identity)
  {
    throw conflict("access_material_unavailable");
  }
  if (identity.generation !== generation || identity.purpose !== "tenant")
  {
    throw conflict("lease_not_accessible");
  }
  return { identity, managedConsole: lease.managedConsole === true, expires: effectiveLeaseAccessExpiry(lease.facts) };
}
