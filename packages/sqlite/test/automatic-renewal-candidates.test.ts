import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { AutomaticLeaseCriteria } from "@hitchlet/leases";
import type { Storage } from "../src/index.js";
import { SQLiteRenewalStore } from "../src/tickets/renewal-store.js";

describe("SQLite automatic Lease candidate lookup", () => {
  it("applies Lease-owned mixed-TTL criteria before the due-work limit", async () => {
    const database: Database.Database = new Database(":memory:");
    try {
      database.exec(`
        CREATE TABLE tickets (
          id TEXT PRIMARY KEY,
          consumer_id TEXT NOT NULL,
          phase TEXT NOT NULL,
          accepted_contract_json TEXT NOT NULL,
          request_json TEXT NOT NULL
        );
        CREATE TABLE leases (
          id TEXT PRIMARY KEY,
          ticket_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          version INTEGER NOT NULL,
          state TEXT NOT NULL,
          starts_at_ms INTEGER NOT NULL,
          claim_by_ms INTEGER NOT NULL,
          claimed_at_ms INTEGER,
          expires_at_ms INTEGER NOT NULL,
          renew_until_ms INTEGER NOT NULL
        );
        CREATE TABLE hitchlet_ticket_relations (
          ticket_id TEXT PRIMARY KEY,
          parent_ticket_id TEXT NOT NULL,
          authority_until_ms INTEGER NOT NULL
        );
        CREATE TABLE lease_renewals (
          id TEXT PRIMARY KEY,
          lease_id TEXT NOT NULL,
          state TEXT NOT NULL
        );
        CREATE TABLE idempotency_keys (
          consumer_id TEXT NOT NULL,
          ticket_id TEXT NOT NULL,
          route_scope TEXT NOT NULL,
          idempotency_key TEXT NOT NULL
        );
      `);
      const insertTicket = database.prepare(
        "INSERT INTO tickets (id,consumer_id,phase,accepted_contract_json,request_json) VALUES (?,?, 'ready', ?, ?)",
      );
      const insertLease = database.prepare(
        "INSERT INTO leases (id,ticket_id,generation,version,state,starts_at_ms,claim_by_ms,claimed_at_ms,expires_at_ms,renew_until_ms) VALUES (?,?,1,1,'active',0,20000,1,?,200000)",
      );

      database.transaction(() => {
        for (let index = 0; index < 101; index++) {
          const id = `short-${index}`;
          insertTicket.run(
            id,
            `consumer-${index}`,
            JSON.stringify({
              automaticLease: true,
              automaticLeaseHorizonSeconds: 1000,
            }),
            JSON.stringify({ lease: { requestedSeconds: 4 } }),
          );
          insertLease.run(`lease-${id}`, id, 12_500);
        }
        insertTicket.run(
          "due-long",
          "consumer-due",
          JSON.stringify({
            automaticLease: true,
            automaticLeaseHorizonSeconds: 1000,
          }),
          JSON.stringify({ lease: { requestedSeconds: 20 } }),
        );
        insertLease.run("lease-due-long", "due-long", 15_000);
        insertTicket.run(
          "expired-delegation",
          "consumer-delegated",
          JSON.stringify({
            automaticLease: true,
            automaticLeaseHorizonSeconds: 1000,
          }),
          JSON.stringify({ lease: { requestedSeconds: 20 } }),
        );
        insertLease.run(
          "lease-expired-delegation",
          "expired-delegation",
          14_000,
        );
        database
          .prepare(
            "INSERT INTO hitchlet_ticket_relations(ticket_id,parent_ticket_id,authority_until_ms) VALUES (?,?,?)",
          )
          .run("expired-delegation", "due-long", 10_000);
      })();

      const storage: Storage = {
        async all<T = Record<string, string | number | bigint | null>>(
          sql: string,
          params = [],
        ): Promise<T[]> {
          return database.prepare(sql).all(...params) as T[];
        },
        async run(): Promise<never> {
          throw new Error("Unused storage method");
        },
        async get<
          T = Record<string, string | number | bigint | null>,
        >(): Promise<T | undefined> {
          throw new Error("Unused storage method");
        },
        async batchTransaction(): Promise<unknown[]> {
          throw new Error("Unused storage method");
        },
        async commitFoundationTicket(): Promise<never> {
          throw new Error("Unused storage method");
        },
        async backup(): Promise<void> {
          throw new Error("Unused storage method");
        },
        async check(): Promise<void> {
          throw new Error("Unused storage method");
        },
        async close(): Promise<void> {
          database.close();
        },
      };
      const criteria: AutomaticLeaseCriteria = {
        nowMs: 10_000,
        minimumAdvanceMs: 2_000,
        advancePerRequestedSecondMs: 500,
        maximumAdvanceMs: 30_000,
      };

      const candidates = await new SQLiteRenewalStore(
        storage,
      ).automaticCandidates(criteria);

      expect(candidates).toHaveLength(1);
      expect(candidates[0]).toMatchObject({
        ticketId: "due-long",
        consumerId: "consumer-due",
        generation: 1,
        leaseVersion: 1,
        requestedSeconds: 20,
      });
    } finally {
      if (database.open) database.close();
    }
  });
});
