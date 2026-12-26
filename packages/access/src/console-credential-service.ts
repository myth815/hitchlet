import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ConsoleCredentialViewSchema, type ConsoleCredentialView } from "@hitchlet/contracts";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import { hyperVInteractiveReceiptSchema, type HyperVInteractiveRequest } from "@hitchlet/contracts/internal";
import type { ConsoleLeaseReadPort, LeaseAccessContext } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import {
  canDestroyConsoleCredential,
  ConsoleCredentialLifecycle,
  type ConsoleCredentialCleanupEvidence,
  type ConsoleCredentialCleanupIntent,
  type ConsoleCredentialIdempotencyPort,
  type ConsoleCredentialIdempotencyReservation,
  type ConsoleCredentialIntent,
  type ConsoleCredentialIntentPort,
} from "./console-credential.js";
import { readConsoleLease, type ConsoleLeaseBinding } from "./console-policy.js";
import { isLeaseAccessible } from "./lease-access.js";

/**
 * Executes the native credential action with its persisted nonce.
 * @param request - Lease-scoped operation, including the original nonce.
 * @returns Native receipt to verify against the intent.
 */
export type ConsoleCredentialExecutor = (request: HyperVInteractiveRequest) => Promise<unknown>;

/** Durable secret material needed by the console credential service. */
interface ConsoleCredentialSecrets
{
  /**
   * Reads material by its existing secret reference.
   * @param ref - Persisted reference.
   * @returns Stored material.
   */
  get(ref: string): Promise<string>;

  /**
   * Creates a secret atomically if it has not already been stored.
   * @param ref - Persisted reference.
   * @param create - Supplier to call when new material is needed.
   * @returns Existing or new secret material.
   */
  getOrCreate(ref: string, create: () => string): Promise<string>;

  /**
   * Removes one reference after cleanup has been verified.
   * @param ref - Persisted reference.
   */
  remove(ref: string): Promise<void>;
}

/** Manages one durable console credential intent for each owned lease generation. */
export class ConsoleCredentialService
{
  /** In-process serialization of preparation, reads and cleanup for each lease generation. */
  private readonly locks: Map<string, Promise<unknown>> = new Map<string, Promise<unknown>>();

  /**
   * Configures the service with durable intent, Lease, encrypted material and native action ports.
   * @param intents - Durable credential intent and cleanup evidence.
   * @param keys - Idempotency reservation store.
   * @param leases - Lease facts and console identity reader.
   * @param secrets - Durable encrypted secret port.
   * @param execute - Native execution port.
   * @param usage - Lease's active-use policy.
   * @param enabled - Whether the installation permits issuance for managed accounts, all supported accounts, or none.
   * @param now - Controller clock in Unix milliseconds.
   */
  public constructor(
    private readonly intents: ConsoleCredentialIntentPort,
    private readonly keys: ConsoleCredentialIdempotencyPort,
    private readonly leases: ConsoleLeaseReadPort,
    private readonly secrets: ConsoleCredentialSecrets,
    private readonly execute: ConsoleCredentialExecutor,
    private readonly usage: LeaseUsagePort,
    private readonly enabled: boolean | "managed" = "managed",
    private readonly now: () => number = Date.now,
  )
  {}

  /**
   * Prepares or resumes the original credential intent for this lease.
   * @param owner - Owning consumer.
   * @param ticket - Ticket owning the allocation.
   * @param generation - Requested allocation generation.
   * @param key - Original request's idempotency key.
   * @returns Current credential result, including a password only when applied and authorized.
   */
  public prepare(owner: string, ticket: string, generation: number, key: string): Promise<ConsoleCredentialView>
  {
    return this.locked(owner, ticket, generation, this.prepareLocked.bind(this, owner, ticket, generation, key));
  }

  /**
   * Reads the original intent without writing another password to the guest.
   * @param owner - Owning consumer.
   * @param ticket - Ticket owning the allocation.
   * @param generation - Requested allocation generation.
   * @returns Status and authorized credential, when applied.
   */
  public read(owner: string, ticket: string, generation: number): Promise<ConsoleCredentialView>
  {
    return this.locked(owner, ticket, generation, this.readLocked.bind(this, owner, ticket, generation));
  }

  /**
   * Reconciles credential cleanup after the original allocation is verified absent.
   */
  public async cleanup(): Promise<void>
  {
    for (const row of await this.intents.pendingCleanup())
    {
      await this.locked(row.owner, row.ticket, row.intent.generation, this.cleanupLocked.bind(this, row));
    }
  }

  /**
   * Runs a local operation in sequence with other work for the exact same lease generation.
   * @param owner - Owning consumer.
   * @param ticket - Ticket owning the allocation.
   * @param generation - Requested allocation generation.
   * @param work - Operation to execute while serialized.
   * @returns The operation outcome, including any failure.
   */
  private locked<T>(owner: string, ticket: string, generation: number, work: () => Promise<T>): Promise<T>
  {
    const lockKey: string = JSON.stringify([owner, ticket, generation]);
    const next: Promise<T> = (this.locks.get(lockKey) ?? Promise.resolve())
      .catch((): undefined => undefined)
      .then(work);
    this.locks.set(lockKey, next);
    void next.finally(this.forgetLock.bind(this, lockKey, next)).catch((): undefined => undefined);
    return next;
  }

  /**
   * Removes a settled lock unless a later operation is already queued.
   * @param key - Lease-specific key.
   * @param settled - Promise that completed.
   */
  private forgetLock(key: string, settled: Promise<unknown>): void
  {
    if (this.locks.get(key) === settled)
    {
      this.locks.delete(key);
    }
  }

  /**
   * Reserves a nonce, stores material once and prepares the native credential.
   * @param owner - Owning consumer.
   * @param ticket - Ticket owning the allocation.
   * @param generation - Requested allocation generation.
   * @param key - Idempotency key for this call.
   * @returns The observed credential view after preparation.
   */
  private async prepareLocked(owner: string, ticket: string, generation: number, key: string): Promise<ConsoleCredentialView>
  {
    const lease: ConsoleLeaseBinding = await readConsoleLease(this.leases, owner, ticket, generation, this.now, this.usage);
    if (!this.canPrepare(lease.managedConsole))
    {
      throw conflict("console_credentials_disabled");
    }
    const hash: string = createHash("sha256").update(JSON.stringify({ ticket, generation })).digest("hex");
    const reservation: ConsoleCredentialIdempotencyReservation = await this.keys.reserve({
      consumerId: owner, scope: "tickets.console.credentials", key, hash, ticketId: ticket, now: this.now(),
    });
    if (reservation.requestHash !== hash)
    {
      throw conflict("idempotency_key_reused");
    }
    let intent: ConsoleCredentialIntent | undefined = (await this.intents.get(owner, ticket, generation))
      ?? (await this.intents.reserve(owner, ticket, {
        version: 1, allocationId: lease.identity.allocationId, generation, nonce: randomUUID(),
        secretRef: `secret:${randomBytes(16).toString("hex")}`, state: "reserved",
      }, this.now()));
    if (!intent || intent.state === "destroyed" || intent.state === "destroying")
    {
      throw conflict("lease_not_accessible");
    }
    if (intent.state === "reserved")
    {
      // The durable reference exists before secret creation so a restart reuses it.
      await this.secrets.getOrCreate(intent.secretRef!, createConsolePassword);
      intent = await this.intents.update(owner, ticket, intent, new ConsoleCredentialLifecycle(intent).markPrepared());
    }
    return this.observe(owner, ticket, intent, "prepare");
  }

  /**
   * Applies the same installation policy to capability discovery and issuance.
   * @param managed - Whether the Runtime provisioned the workspace account.
   * @returns Whether this account supports password preparation.
   */
  private canPrepare(managed: boolean): boolean
  {
    return this.enabled === true || (this.enabled === "managed" && managed);
  }

  /**
   * Reads local recovery state or inspects a previously prepared native credential.
   * @param owner - Owning consumer.
   * @param ticket - Ticket owning the allocation.
   * @param generation - Requested allocation generation.
   * @returns Current view, with cleanup state visible after access is no longer usable.
   */
  private async readLocked(owner: string, ticket: string, generation: number): Promise<ConsoleCredentialView>
  {
    const lease: LeaseAccessContext | undefined = await this.leases.readLeaseAccessContext(ticket, owner);
    if (!lease)
    {
      throw notFound();
    }
    const intent: ConsoleCredentialIntent | undefined = await this.intents.get(owner, ticket, generation);
    const leaseExpiry: number = lease.facts.expiresAtMs ?? 0;
    const expiresAtMs: number = Math.min(leaseExpiry, lease.facts.authorityUntilMs ?? leaseExpiry);
    const base: Pick<ConsoleCredentialView, "ticketId" | "generation" | "expiresAt"> = {
      ticketId: ticket, generation, expiresAt: new Date(expiresAtMs).toISOString(),
    };
    if (!intent)
    {
      const available: boolean = lease.executionMode === "hyperv" &&
        this.canPrepare(lease.managedConsole === true) &&
        isLeaseAccessible(lease.facts, generation, this.now(), this.usage);
      return ConsoleCredentialViewSchema.parse({
        ...base, status: "not_prepared", ...(available ? { canPrepare: true } : {}),
      });
    }
    if (intent.state === "destroyed" || intent.state === "destroying")
    {
      return ConsoleCredentialViewSchema.parse({
        ...base, credentialId: intent.nonce, status: intent.state === "destroyed" ? "destroyed" : "cleanup_pending",
      });
    }
    if (lease.facts.phase !== "ready" || lease.facts.generation !== generation
      || !this.usage.isUsable({
        state: lease.facts.leaseState, claimedAtMs: lease.facts.claimedAtMs, expiresAtMs: lease.facts.expiresAtMs,
        ...(lease.facts.authorityUntilMs === undefined ? {} : { authorityUntilMs: lease.facts.authorityUntilMs }),
      }, this.now()))
    {
      return ConsoleCredentialViewSchema.parse({ ...base, credentialId: intent.nonce, status: "cleanup_pending" });
    }
    // A revoked lease cannot expose its former credential while cleanup is pending.
    await readConsoleLease(this.leases, owner, ticket, generation, this.now, this.usage);
    if (intent.state === "reserved")
    {
      return ConsoleCredentialViewSchema.parse({ ...base, credentialId: intent.nonce, status: "pending" });
    }
    return this.observe(owner, ticket, intent, "inspect");
  }

  /**
   * Calls the native provider using the saved nonce and verifies the returned identity and authorization.
   * @param owner - Owning consumer.
   * @param ticket - Ticket owning the allocation.
   * @param intent - Original durable intent.
   * @param mode - Inspect only or prepare the original password.
   * @returns Credential view bounded by the current authorization.
   */
  private async observe(owner: string, ticket: string, intent: ConsoleCredentialIntent, mode: "inspect" | "prepare"): Promise<ConsoleCredentialView>
  {
    const lease: ConsoleLeaseBinding = await readConsoleLease(this.leases, owner, ticket, intent.generation, this.now, this.usage);
    if (lease.identity.allocationId !== intent.allocationId)
    {
      throw conflict("lease_not_accessible");
    }
    // Missing prepared material cannot be replaced because the guest may already have applied it.
    let password: string;
    try
    {
      password = await this.secrets.get(intent.secretRef!);
    }
    catch
    {
      throw conflict("access_material_unavailable");
    }
    const passwordHash: string = createHash("sha256").update(password).digest("hex");
    let status: "unknown" | "not_applied" | "applied" = "unknown";
    try
    {
      const result: ReturnType<typeof hyperVInteractiveReceiptSchema.parse> = hyperVInteractiveReceiptSchema.parse(await this.execute({
        identity: lease.identity, nonce: intent.nonce, passwordHash, expiresAt: new Date(lease.expires).toISOString(), mode,
        ...(mode === "prepare" ? { password } : {}),
      }));
      if (JSON.stringify(result.identity) !== JSON.stringify(lease.identity) || result.nonce !== intent.nonce || result.passwordHash !== passwordHash)
      {
        throw Error("Credential receipt mismatch");
      }
      status = result.status;
    }
    catch
    {
      // Unknown delivery remains recoverable using the saved nonce.
    }
    await this.intents.update(owner, ticket, intent, new ConsoleCredentialLifecycle(intent).recordObservation(status));
    const after: ConsoleLeaseBinding = await readConsoleLease(this.leases, owner, ticket, intent.generation, this.now, this.usage);
    return ConsoleCredentialViewSchema.parse({
      ticketId: ticket, generation: intent.generation, credentialId: intent.nonce, expiresAt: new Date(after.expires).toISOString(),
      status: status === "applied" ? "ready" : status === "not_applied" ? "pending" : "unknown",
      ...(status === "applied" ? { authentication: { kind: "ephemeral_password", username: "workspace", password } } : {}),
    });
  }

  /**
   * Confirms native cleanup evidence and removes the exact stored credential material.
   * @param row - One candidate from the durable cleanup scan.
   */
  private async cleanupLocked(row: ConsoleCredentialCleanupIntent): Promise<void>
  {
    let intent: ConsoleCredentialIntent | undefined = await this.intents.get(row.owner, row.ticket, row.intent.generation);
    if (!intent || intent.state === "destroyed")
    {
      return;
    }
    const evidence: ConsoleCredentialCleanupEvidence | undefined = await this.intents.cleanupEvidence(row.owner, row.ticket, intent);
    if (!evidence || !canDestroyConsoleCredential(evidence))
    {
      return;
    }
    if (intent.state !== "destroying")
    {
      intent = await this.intents.update(row.owner, row.ticket, intent, new ConsoleCredentialLifecycle(intent).beginDestruction());
    }
    await this.secrets.remove(intent.secretRef!);
    await this.intents.update(row.owner, row.ticket, intent, new ConsoleCredentialLifecycle(intent).completeDestruction());
  }
}

/**
 * Generates a transient guest password after its reference is persisted.
 * @returns A password meeting the guest's complexity requirements.
 */
function createConsolePassword(): string
{
  return `Aa1!${randomBytes(32).toString("base64url")}`;
}
