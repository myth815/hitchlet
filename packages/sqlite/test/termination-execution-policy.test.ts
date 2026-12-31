import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  ConsumerTicketEndRequestSchema,
  type RetentionIntent,
} from "@hitchlet/contracts";
import { planStorageCapture } from "@hitchlet/resources/checkout-storage";
import {
  ReturnEnvironment,
  TicketWriteConflict,
} from "@hitchlet/tickets/termination";
import type { TicketCommandService } from "@hitchlet/tickets/commands";
import { StorageError, type Storage } from "../src/index.js";
import type { Statement } from "../src/protocol.js";
import { SQLiteTicketTerminationStore } from "../src/tickets/termination-store.js";

function fixture(
  phase: "queued" | "provisioning" | "ready",
  retention?: RetentionIntent,
) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE tickets(id TEXT PRIMARY KEY,consumer_id TEXT,phase TEXT,version INTEGER,
      request_json TEXT,terminal_reason TEXT,ready_at_ms INTEGER,cleanup_status TEXT,
      termination_requested_at_ms INTEGER,updated_at_ms INTEGER,released_at_ms INTEGER);
    CREATE TABLE allocations(id TEXT PRIMARY KEY,ticket_id TEXT,desired_state TEXT,control_version INTEGER,
      version INTEGER,updated_at_ms INTEGER,generation INTEGER,runtime_identity_id TEXT,image_artifact_id TEXT);
    CREATE TABLE operations(id TEXT PRIMARY KEY,installation_id TEXT,allocation_id TEXT,runtime_identity_id TEXT,
      connection_revision_id TEXT,image_artifact_id TEXT,generation INTEGER,control_version INTEGER,controller_epoch INTEGER,
      kind TEXT,step_key TEXT,dedup_key TEXT,state TEXT,request_hash TEXT,intent_json TEXT,next_check_at_ms INTEGER,
      deadline_ms INTEGER,created_at_ms INTEGER,updated_at_ms INTEGER,owner_token TEXT,locked_until_ms INTEGER,version INTEGER DEFAULT 1);
    CREATE TABLE leases(id TEXT PRIMARY KEY,ticket_id TEXT,allocation_id TEXT,generation INTEGER,state TEXT,
      version INTEGER,updated_at_ms INTEGER,revoked_at_ms INTEGER,claimed_at_ms INTEGER);
    CREATE TABLE lease_renewals(id TEXT,lease_id TEXT,operation_id TEXT,state TEXT,rejection_json TEXT,version INTEGER,updated_at_ms INTEGER);
    CREATE TABLE hyperv_ubuntu_bases(allocation_id TEXT,release_requested_at_ms INTEGER,docker_node_id TEXT);
    CREATE TABLE nodes(id TEXT,admission TEXT,version INTEGER,updated_at_ms INTEGER);
    CREATE TABLE events(aggregate_type TEXT,aggregate_id TEXT,aggregate_version INTEGER,event_type TEXT,
      consumer_id TEXT,occurred_at_ms INTEGER,payload_json TEXT);
    CREATE TABLE checkout_storage_ticket_bindings(owner_id TEXT,allocation_id TEXT,ticket_id TEXT,lease_id TEXT,
      provision_operation_id TEXT,binding_json TEXT);
    CREATE TABLE checkout_storage_operations(owner_id TEXT,id TEXT,kind TEXT,idempotency_key TEXT,request_json TEXT,
      state TEXT,updated_at TEXT,reserved_bytes INTEGER,plan_json TEXT);
    CREATE TABLE checkout_storage_pins(owner_id TEXT,pin_id TEXT,version_id TEXT);
  `);
  const planner = vi.fn(
    (
      disks: string,
      policy: string,
      fence: string,
      retain: number,
      checkout: string | null,
    ) => {
      const result = planStorageCapture(
        JSON.parse(disks),
        JSON.parse(policy),
        JSON.parse(fence),
        retain === 1,
        checkout ?? undefined,
      );
      if (!result)
        throw Error("Storage capture has no retained disk selection");
      return JSON.stringify(result);
    },
  );
  db.function(
    "hitchlet_capture_plan",
    (disks, policy, fence, retain, checkout) =>
      planner(
        String(disks),
        String(policy),
        String(fence),
        Number(retain),
        typeof checkout === "string" ? checkout : null,
      ),
  );
  const ticketId = randomUUID(),
    consumerId = randomUUID(),
    allocation = randomUUID(),
    lease = randomUUID(),
    cleanup = randomUUID(),
    provision = randomUUID();
  const disks = {
    systemVersionId: randomUUID(),
    workspaces: ["work", "data"].map((name) => ({
      name,
      slotId: randomUUID(),
      versionId: randomUUID(),
    })),
  };
  db.prepare(
    "INSERT INTO tickets(id,consumer_id,phase,version,request_json,ready_at_ms) VALUES(?,?,?,?,?,?)",
  ).run(
    ticketId,
    consumerId,
    phase,
    2,
    JSON.stringify(retention ? { retention } : {}),
    phase === "ready" ? 1 : null,
  );
  if (phase !== "queued") {
    db.prepare(
      "INSERT INTO allocations VALUES(?,?, 'present',1,1,0,1,'runtime','image')",
    ).run(allocation, ticketId);
    db.prepare("INSERT INTO leases VALUES(?,?,?,1,?,1,0,NULL,?)").run(
      lease,
      ticketId,
      allocation,
      phase === "ready" ? "active" : "pending",
      phase === "ready" ? 1 : null,
    );
    db.prepare(
      "INSERT INTO operations(id,installation_id,allocation_id,connection_revision_id,generation,control_version,controller_epoch,kind,state,intent_json) VALUES(?,?,?,'rev',1,1,1,'allocation.provision','running','{}')",
    ).run(provision, "installation", allocation);
    const binding = {
      consumerId,
      disks,
      fence: {
        operationId: provision,
        ticketId,
        leaseId: lease,
        allocationId: allocation,
        generation: 1,
        controlVersion: 1,
      },
    };
    db.prepare(
      "INSERT INTO checkout_storage_ticket_bindings VALUES(?,?,?,?,?,?)",
    ).run(
      consumerId,
      allocation,
      ticketId,
      lease,
      provision,
      JSON.stringify(binding),
    );
  }
  const batch = vi.fn(async (statements: readonly Statement[]) => {
    db.exec("BEGIN");
    try {
      for (const statement of statements) {
        if (statement.kind !== "run")
          throw Error("unexpected read in termination");
        const result = db
          .prepare(statement.sql)
          .run(...(statement.params as SQLInputValue[]));
        if (
          statement.expectChanges !== undefined &&
          Number(result.changes) !== statement.expectChanges
        )
          throw new StorageError(
            "STORAGE_CAS_FAILED",
            "Compare-and-swap condition failed",
          );
      }
      db.exec("COMMIT");
      return [];
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  const storage = {
    async get(sql: string, params: SQLInputValue[]) {
      return db.prepare(sql).get(...params);
    },
    batchTransaction: batch,
  } as unknown as Storage;
  const store = new SQLiteTicketTerminationStore(storage);
  const workflow = new ReturnEnvironment(
    store,
    { idempotent: vi.fn<TicketCommandService["idempotent"]>() },
    {
      now: () => 100,
      id: () => cleanup,
      events: undefined,
    },
  );
  const intent = () => {
    const row = db
      .prepare(
        "SELECT intent_json FROM operations WHERE kind='allocation.cleanup'",
      )
      .get();
    return row ? JSON.parse(String(row.intent_json)) : undefined;
  };
  const ticket = () =>
    db.prepare("SELECT phase,version FROM tickets WHERE id=?").get(ticketId);
  const saves = () =>
    db.prepare("SELECT plan_json FROM checkout_storage_operations").all();
  return {
    db,
    disks,
    ticketId,
    consumerId,
    cleanup,
    store,
    workflow,
    batch,
    planner,
    intent,
    ticket,
    saves,
  };
}

it("rejects an execution-retaining ready end before the termination transaction, resolving inherited policy", async () => {
  expect(
    ConsumerTicketEndRequestSchema.safeParse({
      desiredState: "closed",
      retainExecution: true,
      retention: { mode: "discard" },
    }).success,
  ).toBe(false);
  const rows = [
    {
      mode: undefined,
      selection: { retainExecution: true },
      code: "invalid_request",
    },
    {
      mode: { mode: "discard" },
      selection: { retainExecution: true },
      code: "invalid_request",
    },
    {
      mode: { mode: "versions", system: true, workspaceSlotIds: [] },
      selection: { retainExecution: true },
      code: "invalid_request",
    },
    {
      mode: { mode: "checkout" },
      selection: { retainExecution: true },
      code: "environment_unsupported",
    },
    {
      mode: { mode: "discard" },
      selection: { retainExecution: true, retention: { mode: "checkout" } },
      code: "environment_unsupported",
    },
  ] as const;
  for (const { mode, selection, code } of rows) {
    const f = fixture("ready", mode as RetentionIntent | undefined);
    try {
      await expect(
        f.workflow.endConsumerTicket(
          f.ticketId,
          f.consumerId,
          undefined,
          selection,
        ),
      ).rejects.toMatchObject({ code });
      expect(f.ticket()).toMatchObject({ phase: "ready", version: 2 });
      expect(f.batch).not.toHaveBeenCalled();
      expect(f.intent()).toBeUndefined();
      expect(f.saves()).toEqual([]);
    } finally {
      f.db.close();
    }
  }
});

it("withdraws never-delivered execution requests without a fabricated save and keeps SQLite defensive against a direct original intent", async () => {
  const queued = fixture("queued", { mode: "checkout" });
  try {
    await queued.workflow.endConsumerTicket(
      queued.ticketId,
      queued.consumerId,
      undefined,
      { retainExecution: true },
    );
    expect(queued.ticket()).toMatchObject({ phase: "released" });
    expect(queued.intent()).toBeUndefined();
    expect(queued.saves()).toEqual([]);
  } finally {
    queued.db.close();
  }
  for (const direct of [false, true]) {
    const f = fixture("provisioning", { mode: "checkout" });
    try {
      if (direct)
        await f.store.cancelAllocated({
          ticketId: f.ticketId,
          consumerId: f.consumerId,
          version: 2,
          now: 100,
          phase: "provisioning",
          generation: 1,
          operationId: f.cleanup,
          reason: "consumer_cancel",
          retainExecution: true,
        });
      else
        await f.workflow.endConsumerTicket(
          f.ticketId,
          f.consumerId,
          undefined,
          { retention: { mode: "checkout" }, retainExecution: true },
        );
      expect(f.ticket()).toMatchObject({ phase: "releasing" });
      expect(f.intent()).toMatchObject({
        retention: { mode: "discard" },
        retainExecution: false,
        saveOperationId: null,
        saveCheckoutId: null,
      });
      expect(f.planner).not.toHaveBeenCalled();
      expect(f.saves()).toEqual([]);
    } finally {
      f.db.close();
    }
  }
});

it("keeps ordinary retained Checkout and versions plus ordinary discard unchanged", async () => {
  for (const mode of ["checkout", "versions", "discard"] as const) {
    const retention: RetentionIntent =
      mode === "versions"
        ? { mode, system: true, workspaceSlotIds: [] }
        : { mode };
    const f = fixture("ready", retention);
    try {
      await f.workflow.endConsumerTicket(f.ticketId, f.consumerId);
      expect(f.ticket()).toMatchObject({ phase: "releasing" });
      expect(f.intent()).toMatchObject({ retention, retainExecution: false });
      if (mode === "discard") {
        expect(f.intent()).toMatchObject({
          saveOperationId: null,
          saveCheckoutId: null,
        });
        expect(f.saves()).toEqual([]);
      } else {
        expect(f.intent().saveOperationId).toEqual(expect.any(String));
        expect(f.intent().saveCheckoutId).toEqual(
          mode === "checkout" ? expect.any(String) : null,
        );
        expect(f.planner).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(f.saves()[0]?.plan_json))).toMatchObject({
          retainExecution: false,
        });
      }
    } finally {
      f.db.close();
    }
  }
});

it("rolls back an unbound ready return and permits a subsequent discard", async () => {
  const policies: RetentionIntent[] = [
    { mode: "checkout" },
    { mode: "versions", system: true, workspaceSlotIds: [] },
  ];
  for (const retention of policies) {
    const f = fixture("ready");
    try {
      f.db.exec("DELETE FROM checkout_storage_ticket_bindings");
      await expect(
        f.workflow.endConsumerTicket(f.ticketId, f.consumerId, undefined, {
          retention,
        }),
      ).rejects.toMatchObject({ code: "environment_unsupported" });
      expect(f.ticket()).toEqual({ phase: "ready", version: 2 });
      expect(f.db.prepare("SELECT state,version FROM leases").get()).toEqual({
        state: "active",
        version: 1,
      });
      expect(
        f.db
          .prepare("SELECT desired_state,control_version FROM allocations")
          .get(),
      ).toEqual({ desired_state: "present", control_version: 1 });
      expect(f.intent()).toBeUndefined();
      expect(f.saves()).toEqual([]);
      expect(f.db.prepare("SELECT * FROM checkout_storage_pins").all()).toEqual(
        [],
      );
      expect(f.db.prepare("SELECT * FROM events").all()).toEqual([]);

      await f.workflow.endConsumerTicket(f.ticketId, f.consumerId, undefined, {
        retention: { mode: "discard" },
      });
      expect(f.ticket()).toMatchObject({ phase: "releasing" });
      expect(f.intent()).toMatchObject({
        saveOperationId: null,
        saveCheckoutId: null,
      });
    } finally {
      f.db.close();
    }
  }
});

it("requires the original owner, allocation, lease, provision and frozen generation", async () => {
  const mismatches = [
    ["owner_id", randomUUID()],
    ["allocation_id", randomUUID()],
    ["lease_id", randomUUID()],
    ["provision_operation_id", randomUUID()],
    ["binding_json=json_set(binding_json,'$.fence.generation',?)", 2],
  ] as const;
  for (const [field, value] of mismatches) {
    const f = fixture("ready", { mode: "checkout" });
    try {
      const assignment = field.includes("=") ? field : field + "=?";
      f.db
        .prepare(`UPDATE checkout_storage_ticket_bindings SET ${assignment}`)
        .run(value);
      await expect(
        f.workflow.endConsumerTicket(f.ticketId, f.consumerId),
      ).rejects.toMatchObject({ code: "environment_unsupported" });
      expect(f.ticket()).toEqual({ phase: "ready", version: 2 });
      expect(f.db.prepare("SELECT state FROM leases").get()).toEqual({
        state: "active",
      });
      expect(f.intent()).toBeUndefined();
      expect(f.saves()).toEqual([]);
    } finally {
      f.db.close();
    }
  }
});

it("pins exactly the selected Workspace parents and rolls back a foreign slot", async () => {
  const f = fixture("ready");
  try {
    const workspaceSlotIds = f.disks.workspaces.map(({ slotId }) => slotId);
    const end = (slots: string[]) =>
      f.workflow.endConsumerTicket(f.ticketId, f.consumerId, undefined, {
        retention: { mode: "versions", system: false, workspaceSlotIds: slots },
      });
    await expect(
      end([workspaceSlotIds[0]!, randomUUID()]),
    ).rejects.toMatchObject({ code: "environment_unsupported" });
    expect(f.ticket()).toEqual({ phase: "ready", version: 2 });
    expect(f.saves()).toEqual([]);

    await end(workspaceSlotIds);
    const pins = f.db
      .prepare(
        "SELECT owner_id,pin_id,version_id FROM checkout_storage_pins ORDER BY version_id",
      )
      .all();
    const { saveOperationId } = f.intent();
    expect(pins).toEqual(
      f.disks.workspaces
        .map(({ versionId }) => versionId)
        .sort()
        .map((versionId) => ({
          owner_id: f.consumerId,
          pin_id: saveOperationId,
          version_id: versionId,
        })),
    );
    expect(JSON.parse(String(f.saves()[0]?.plan_json))).toMatchObject({
      fence: {
        ticketId: f.ticketId,
        operationId: saveOperationId,
        generation: 1,
        controlVersion: 2,
      },
      targets: f.disks.workspaces.map(({ slotId, versionId }) => ({
        slot: { kind: "workspace", slotId },
        parentVersionId: versionId,
      })),
    });
  } finally {
    f.db.close();
  }
});

it("rolls back a ready return when SQLite omits a required plan or pin", async () => {
  for (const table of [
    "checkout_storage_operations",
    "checkout_storage_pins",
  ]) {
    const f = fixture("ready", { mode: "checkout" });
    try {
      f.db.exec(
        `CREATE TRIGGER omit_required_storage BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE); END`,
      );
      await expect(
        f.workflow.endConsumerTicket(f.ticketId, f.consumerId),
      ).rejects.toBeInstanceOf(TicketWriteConflict);
      expect(f.ticket()).toEqual({ phase: "ready", version: 2 });
      expect(f.db.prepare("SELECT state FROM leases").get()).toEqual({
        state: "active",
      });
      expect(f.intent()).toBeUndefined();
      expect(f.saves()).toEqual([]);
    } finally {
      f.db.close();
    }
  }
});

it("rechecks a withdrawal race that delivered state before cancellation and preserves ordinary pre-ready retention rules", async () => {
  const raced = fixture("provisioning", { mode: "checkout" });
  try {
    const write = vi
      .spyOn(raced.store, "cancelAllocated")
      .mockImplementationOnce(async () => {
        raced.db
          .prepare(
            "UPDATE tickets SET phase='ready',ready_at_ms=1,version=3 WHERE id=?",
          )
          .run(raced.ticketId);
        throw new TicketWriteConflict();
      });
    await expect(
      raced.workflow.endConsumerTicket(
        raced.ticketId,
        raced.consumerId,
        undefined,
        { retainExecution: true },
      ),
    ).rejects.toMatchObject({ code: "environment_unsupported" });
    expect(write).toHaveBeenCalledOnce();
    expect(raced.ticket()).toMatchObject({ phase: "ready", version: 3 });
    expect(raced.batch).not.toHaveBeenCalled();
    expect(raced.intent()).toBeUndefined();
  } finally {
    raced.db.close();
  }
  const ordinary = fixture("provisioning");
  try {
    await expect(
      ordinary.workflow.endConsumerTicket(
        ordinary.ticketId,
        ordinary.consumerId,
        undefined,
        { retention: { mode: "checkout" } },
      ),
    ).rejects.toMatchObject({ code: "ticket_version_conflict" });
    expect(ordinary.batch).not.toHaveBeenCalled();
  } finally {
    ordinary.db.close();
  }
});
