import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  canDestroyConsoleCredential,
  ConsoleCredentialLifecycle,
  type ConsoleCredentialIdempotencyPort,
  type ConsoleCredentialIntentPort,
  type ConsoleCredentialIntent,
} from "@hitchlet/access";
import {
  ConsoleCredentialViewSchema,
  type ConsoleCredentialView,
} from "@hitchlet/contracts";
import {
  hyperVInteractiveReceiptSchema,
  type HyperVInteractiveRequest,
} from "@hitchlet/contracts/internal";
import type {
  ConsoleLeaseReadPort,
  LeaseAccessContext,
} from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { LeaseTiming } from "@hitchlet/leases";
import type { LocalSecretStore } from "../../identity/secrets/secret-store.js";
import { readConsoleLease } from "./console.js";
import { conflict, notFound } from "../../common/application-error.js";
export type ConsoleCredentialExecutor = (
  request: HyperVInteractiveRequest,
) => Promise<unknown>;
/** One durable intent per lease generation. Reads recover outcomes; they never change a password. */
export class ConsoleCredentialService {
  private readonly intents: ConsoleCredentialIntentPort;
  private readonly keys: ConsoleCredentialIdempotencyPort;
  private readonly locks = new Map<string, Promise<unknown>>();
  constructor(
    intents: ConsoleCredentialIntentPort,
    keys: ConsoleCredentialIdempotencyPort,
    private readonly leases: ConsoleLeaseReadPort,
    private readonly secrets: Pick<
      LocalSecretStore,
      "get" | "getOrCreate" | "remove"
    >,
    private readonly execute: ConsoleCredentialExecutor,
    private readonly enabled = false,
    private readonly now = Date.now,
    private readonly usage: LeaseUsagePort = new LeaseTiming(),
  ) {
    this.intents = intents;
    this.keys = keys;
  }
  private locked<T>(
    owner: string,
    ticket: string,
    gen: number,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([owner, ticket, gen]);
    const next = (this.locks.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(work);
    this.locks.set(key, next);
    void next
      .finally(() => {
        if (this.locks.get(key) === next) this.locks.delete(key);
      })
      .catch(() => {});
    return next;
  }
  prepare(owner: string, ticket: string, generation: number, key: string) {
    if (!this.enabled)
      return Promise.reject(conflict("console_credentials_disabled"));
    return this.locked(owner, ticket, generation, async () => {
      const lease = await readConsoleLease(
        this.leases,
        owner,
        ticket,
        generation,
        this.now,
        this.usage,
      );
      const hash = createHash("sha256")
        .update(JSON.stringify({ ticket, generation }))
        .digest("hex");
      const reservation = await this.keys.reserve({
        consumerId: owner,
        scope: "tickets.console.credentials",
        key,
        hash,
        ticketId: ticket,
        now: this.now(),
      });
      if (reservation.requestHash !== hash)
        throw conflict("idempotency_key_reused");
      let intent =
        (await this.intents.get(owner, ticket, generation)) ??
        (await this.intents.reserve(
          owner,
          ticket,
          {
            version: 1,
            allocationId: lease.identity.allocationId,
            generation,
            nonce: randomUUID(),
            secretRef: `secret:${randomBytes(16).toString("hex")}`,
            state: "reserved",
          },
          this.now(),
        ));
      if (!intent || ["destroyed", "destroying"].includes(intent.state))
        throw conflict("lease_not_accessible");
      if (intent.state === "reserved") {
        // The reference is in SQLite before encrypted material is created; crashes reuse the same reference.
        await this.secrets.getOrCreate(
          intent.secretRef!,
          () => "Aa1!" + randomBytes(32).toString("base64url"),
        );
        intent = await this.intents.update(
          owner,
          ticket,
          intent,
          new ConsoleCredentialLifecycle(intent).markPrepared(),
        );
      }
      return this.observe(owner, ticket, intent, "prepare");
    });
  }
  read(owner: string, ticket: string, generation: number) {
    return this.locked(owner, ticket, generation, async () => {
      const lease: LeaseAccessContext | undefined =
        await this.leases.readLeaseAccessContext(ticket, owner);
      if (!lease) throw notFound();
      const intent = await this.intents.get(owner, ticket, generation);
      const leaseExpiry: number = lease.facts.expiresAtMs ?? 0;
      const expiresAtMs: number = Math.min(
        leaseExpiry,
        lease.facts.authorityUntilMs ?? leaseExpiry,
      );
      const base = {
        ticketId: ticket,
        generation,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
      if (!intent)
        return ConsoleCredentialViewSchema.parse({
          ...base,
          status: "not_prepared",
        });
      if (intent.state === "destroyed" || intent.state === "destroying")
        return ConsoleCredentialViewSchema.parse({
          ...base,
          credentialId: intent.nonce,
          status:
            intent.state === "destroyed" ? "destroyed" : "cleanup_pending",
        });
      if (
        lease.facts.phase !== "ready" ||
        lease.facts.generation !== generation ||
        !this.usage.isUsable(
          {
            state: lease.facts.leaseState,
            claimedAtMs: lease.facts.claimedAtMs,
            expiresAtMs: lease.facts.expiresAtMs,
            ...(lease.facts.authorityUntilMs === undefined
              ? {}
              : { authorityUntilMs: lease.facts.authorityUntilMs }),
          },
          this.now(),
        )
      )
        return ConsoleCredentialViewSchema.parse({
          ...base,
          credentialId: intent.nonce,
          status: "cleanup_pending",
        });
      // A released lease never exposes its former password, even while deletion proof is pending.
      await readConsoleLease(
        this.leases,
        owner,
        ticket,
        generation,
        this.now,
        this.usage,
      );
      if (intent.state === "reserved")
        return ConsoleCredentialViewSchema.parse({
          ...base,
          credentialId: intent.nonce,
          status: "pending",
        });
      return this.observe(owner, ticket, intent, "inspect");
    });
  }
  private async observe(
    owner: string,
    ticket: string,
    intent: ConsoleCredentialIntent,
    mode: "inspect" | "prepare",
  ): Promise<ConsoleCredentialView> {
    const lease = await readConsoleLease(
      this.leases,
      owner,
      ticket,
      intent.generation,
      this.now,
      this.usage,
    );
    if (lease.identity.allocationId !== intent.allocationId)
      throw conflict("lease_not_accessible");
    // Missing/corrupt prepared material is NOT regenerated. The guest may already have applied it.
    let password: string;
    try {
      password = await this.secrets.get(intent.secretRef!);
    } catch {
      throw conflict("access_material_unavailable");
    }
    const passwordHash = createHash("sha256").update(password).digest("hex");
    let status: "unknown" | "not_applied" | "applied" = "unknown";
    try {
      const result = hyperVInteractiveReceiptSchema.parse(
        await this.execute({
          identity: lease.identity,
          nonce: intent.nonce,
          passwordHash,
          expiresAt: new Date(lease.expires).toISOString(),
          mode,
          ...(mode === "prepare" ? { password } : {}),
        }),
      );
      if (
        JSON.stringify(result.identity) !== JSON.stringify(lease.identity) ||
        result.nonce !== intent.nonce ||
        result.passwordHash !== passwordHash
      )
        throw Error("Credential receipt mismatch");
      status = result.status;
    } catch {
      /* Unknown delivery remains recoverable by inspection with the saved nonce. */
    }
    await this.intents.update(
      owner,
      ticket,
      intent,
      new ConsoleCredentialLifecycle(intent).recordObservation(status),
    );
    const after = await readConsoleLease(
      this.leases,
      owner,
      ticket,
      intent.generation,
      this.now,
      this.usage,
    );
    return ConsoleCredentialViewSchema.parse({
      ticketId: ticket,
      generation: intent.generation,
      credentialId: intent.nonce,
      expiresAt: new Date(after.expires).toISOString(),
      status:
        status === "applied"
          ? "ready"
          : status === "not_applied"
            ? "pending"
            : "unknown",
      ...(status === "applied"
        ? {
            authentication: {
              kind: "ephemeral_password",
              username: "workspace",
              password,
            },
          }
        : {}),
    });
  }
  async cleanup() {
    for (const row of await this.intents.pendingCleanup()) {
      const value = row.intent;
      await this.locked(row.owner, row.ticket, value.generation, async () => {
        let intent = await this.intents.get(
          row.owner,
          row.ticket,
          value.generation,
        );
        if (!intent || intent.state === "destroyed") return;
        const evidence = await this.intents.cleanupEvidence(
          row.owner,
          row.ticket,
          intent,
        );
        if (!evidence || !canDestroyConsoleCredential(evidence)) return;
        if (intent.state !== "destroying")
          intent = await this.intents.update(
            row.owner,
            row.ticket,
            intent,
            new ConsoleCredentialLifecycle(intent).beginDestruction(),
          );
        await this.secrets.remove(intent.secretRef!);
        await this.intents.update(
          row.owner,
          row.ticket,
          intent,
          new ConsoleCredentialLifecycle(intent).completeDestruction(),
        );
      });
    }
  }
}
