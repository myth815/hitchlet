import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AcquireRejectedError } from "@hitchlet/contracts/application-errors";
import type { EngineDeploymentView } from "@hitchlet/contracts/admin";
import type { AcquireOptions } from "@hitchlet/contracts/ticket-admission";
import { openStorage, SQLiteInstallationStore } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import { EngineRetirementService } from "../src/workflows/manage-platform/engine-retirement.js";
import {
  SQLiteEngineRetirementStore,
  SQLiteMachineNodeStore,
  SQLiteEngineEnvironmentStore,
} from "@hitchlet/sqlite/inventory";
import { EngineEnvironments } from "../src/workflows/manage-infrastructure/engine-environments.js";

it("replays the same Ticket after an interrupted write, and only replaces a durably rejected key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-host-container-"));
  const db = await openStorage(directory);
  try {
    const users = await initializeSimulatorLedger(db);
    const machine = randomUUID();
    const node = randomUUID();
    const host = randomUUID();
    let now = Date.now();
    await db.run(
      "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,created_at_ms,updated_at_ms) VALUES(?,'Ubuntu','local','dedicated','linux','arm64',?,?)",
      [machine, now, now],
    );
    await db.run(
      "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,2000,4096,4096,?,?)",
      [machine, machine, now, now],
    );
    await db.run(
      "INSERT INTO host_enrollments(id,host_identity,machine_id,snapshot_json,device_credential_hash) VALUES(?,?,?,?,?)",
      [
        host,
        host,
        machine,
        JSON.stringify({ version: "Ubuntu 24.04" }),
        "a".repeat(64),
      ],
    );
    const nativeId = "native-host-docker";
    const connections = new SQLiteProviderConnectionStore(db);
    await connections.connectDockerOverDevice(host, machine, {
      transport: "device",
      engineId: nativeId,
      dockerVersion: "29.1.3",
      apiVersion: "1.52",
      minimumApiVersion: "1.44",
      os: "linux",
      architecture: "arm64",
      cpuCount: 2,
      memoryBytes: 4_294_967_296,
      containerCount: 0,
      unmanagedContainerCount: 0,
    });
    await db.run(
      `INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,created_at_ms,updated_at_ms)
       SELECT ?,?,'Docker','docker',p.id,r.id,?,?,? FROM runtime_identities r JOIN provider_connections p ON p.runtime_identity_id=r.id WHERE r.native_id=?`,
      [node, machine, machine, now, now, nativeId],
    );
    const body = {
      image: { versionId: users.imageVersionId },
      networkProfileId: users.networkProfileId,
      resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
    };
    const id = randomUUID();
    const another = randomUUID();
    const expectedRequest = {
      ...body,
      kind: "container",
      locality: "local_only",
      allowedMachineIds: [machine],
      allowedNodeIds: [node],
      allowedProviders: ["docker"],
    };
    const committed = new Map<string, string>();
    const onFailure = vi.fn();
    const view: EngineDeploymentView = { available: true, operation: null };
    const start = vi.fn(async () => {
      view.operation = {
        id: randomUUID(),
        machineId: machine,
        engine: "docker-engine",
        provider: "docker",
        phase: "running",
        nodeId: null,
        engineVersion: null,
        issue: null,
      };
      return view.operation;
    });
    let rejectNext = false;
    let interrupt = true;
    const acquire = vi.fn(
      async (
        actor: string,
        key: string,
        input: unknown,
        options?: AcquireOptions,
      ) => {
        expect(actor).toBe(users.adminId);
        expect(input).toEqual(expectedRequest);
        expect(options).toEqual({ automaticLease: true });
        const prior = committed.get(key);
        if (prior)
          return { ticketId: prior, phase: "queued" as const, replayed: true };
        if (rejectNext) {
          rejectNext = false;
          throw new AcquireRejectedError("queue_limit_exceeded");
        }
        const ticketId = randomUUID();
        committed.set(key, ticketId);
        if (interrupt) {
          interrupt = false;
          throw new Error("connection lost after Ticket commit");
        }
        return { ticketId, phase: "queued" as const, replayed: false };
      },
    );
    const create = () =>
      new EngineEnvironments(
        new SQLiteEngineEnvironmentStore(db),
        {
          view: async (selected) => {
            expect(selected).toBe(machine);
            return view;
          },
          start,
        },
        { acquire },
        onFailure,
        () => now,
      );
    let service = create();
    const tick = async () => {
      now += 5_000;
      await service.reconcile();
    };
    const status = async (search: string) =>
      (await service.list(users.adminId, machine)).find(
        (item) => item.id === search,
      );
    await service.submit(users.adminId, machine, id, body);
    await tick();
    expect(start).toHaveBeenCalledExactlyOnceWith(
      machine,
      users.adminId,
      onFailure,
    );

    view.operation = {
      ...view.operation!,
      phase: "registered",
      nodeId: node,
      engineVersion: "29.1.3",
    };
    await tick();
    await tick();
    expect(await status(id)).toMatchObject({
      phase: "waiting_for_qualification",
      nodeId: node,
    });
    expect(acquire).not.toHaveBeenCalled();

    await db.run("UPDATE machines SET admission='enabled' WHERE id=?", [
      machine,
    ]);
    await db.run("UPDATE nodes SET admission='enabled' WHERE id=?", [node]);
    await tick();
    onFailure.mockImplementationOnce(() => {
      throw new Error("Controller stopped");
    });
    await expect(tick()).rejects.toThrow("Controller stopped");
    expect(await status(id)).toMatchObject({
      phase: "submitting_ticket",
      nodeId: node,
    });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "connection lost after Ticket commit",
      }),
    );
    await new SQLiteInstallationStore(db).advanceControllerEpoch();
    service = create();
    await tick();
    const originalTicket = (await status(id))?.ticketId;
    expect(originalTicket).toEqual(expect.any(String));
    expect(await status(id)).toMatchObject({
      phase: "ticket_submitted",
      ticketId: originalTicket,
    });
    expect(originalTicket).toBe(
      acquire.mock.calls[0]
        ? committed.get(acquire.mock.calls[0][1])
        : undefined,
    );
    expect(acquire.mock.calls[1]?.[1]).toBe(acquire.mock.calls[0]?.[1]);

    await service.submit(users.adminId, machine, another, body);
    rejectNext = true;
    await tick();
    await tick();
    await tick();
    expect(await status(another)).toMatchObject({
      phase: "failed",
      issue: "queue_limit_exceeded",
    });
    await service.retry(users.adminId, machine, another);
    await tick();
    await tick();
    expect(await status(another)).toMatchObject({
      phase: "ticket_submitted",
      ticketId: expect.any(String),
    });
    expect((await status(another))?.ticketId).not.toBe(originalTicket);
    expect(acquire.mock.calls[3]?.[1]).not.toBe(acquire.mock.calls[2]?.[1]);
    expect(committed.size).toBe(2);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  { action: undefined, ownedByHitchlet: true, os: "linux", arch: "arm64" },
  { action: "uninstall", ownedByHitchlet: false, os: "linux", arch: "arm64" },
  { action: "uninstall", ownedByHitchlet: true, os: "macos", arch: "arm64" },
  { action: "uninstall", ownedByHitchlet: true, os: "windows", arch: "amd64" },
] as const)(
  "drains one exact engine before retirement on $os ($action)",
  async ({ action, ownedByHitchlet, os, arch }) => {
    const directory = await mkdtemp(
      join(tmpdir(), "hitchlet-engine-retirement-"),
    );
    const db = await openStorage(directory);
    try {
      const users = await initializeSimulatorLedger(db);
      const machine = randomUUID(),
        enrollment = randomUUID(),
        node = randomUUID(),
        allocation = randomUUID();
      let now = Date.now();
      await db.run(
        "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,admission,created_at_ms,updated_at_ms) VALUES(?,'Host','local','dedicated',?,?,'enabled',?,?)",
        [machine, os, arch, now, now],
      );
      await db.run(
        "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,2000,4096,4096,?,?)",
        [machine, machine, now, now],
      );
      await db.run(
        "INSERT INTO host_enrollments(id,host_identity,machine_id,snapshot_json,device_credential_hash) VALUES(?,?,?,?,?)",
        [enrollment, enrollment, machine, "{}", "a".repeat(64)],
      );
      const connect = new SQLiteProviderConnectionStore(db);
      const engine = {
        transport: "device" as const,
        engineId: randomUUID(),
        dockerVersion: "29.1.3",
        apiVersion: "1.52",
        minimumApiVersion: "1.44",
        os: "linux",
        architecture: arch,
        cpuCount: 2,
        memoryBytes: 4_294_967_296,
        containerCount: 0,
        unmanagedContainerCount: 0,
      };
      await db.run(
        "UPDATE host_enrollments SET snapshot_json=?,device_last_seen_at_ms=? WHERE id=?",
        [
          JSON.stringify({
            enginesObservedAtMs: now,
            dockerEngines: [
              {
                nativeId: engine.engineId,
                systemPackage: os === "linux",
                source: os === "linux" ? "Docker" : "Docker Desktop",
                version: engine.dockerVersion,
              },
              {
                nativeId: "sibling-native-engine",
                source: "Docker Rootless",
                version: engine.dockerVersion,
              },
            ],
          }),
          now,
          enrollment,
        ],
      );
      await connect.connectDockerOverDevice(
        enrollment,
        machine,
        engine,
        ownedByHitchlet,
      );
      await connect.connectDockerOverDevice(enrollment, machine, {
        ...engine,
        engineId: "sibling-native-engine",
      });
      const sibling = randomUUID();
      const siblingAllocation = randomUUID();
      await db.run(
        "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,created_at_ms,updated_at_ms) SELECT ?,?,'Sibling','docker',c.id,c.runtime_identity_id,?,'enabled',?,? FROM provider_connections c JOIN runtime_identities ri ON ri.id=c.runtime_identity_id WHERE ri.native_id=?",
        [sibling, machine, machine, now, now, "sibling-native-engine"],
      );
      await db.run(
        "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,observed_state,ownership_json,created_at_ms) SELECT ?,'infrastructure',n.machine_id,n.id,n.runtime_identity_id,(SELECT id FROM image_artifacts LIMIT 1),1,'present','running','{}',? FROM nodes n WHERE n.id=?",
        [siblingAllocation, now, sibling],
      );
      await db.run(
        "INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms) VALUES(?,?,?,'committed',500,256,0,?)",
        [randomUUID(), siblingAllocation, machine, now],
      );
      const binding = (await db.get<{
        id: string;
        runtime: string;
        revision: string;
      }>(
        "SELECT id,runtime_identity_id AS runtime,current_revision_id AS revision FROM provider_connections WHERE runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=?)",
        [engine.engineId],
      ))!;
      await db.run(
        "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,created_at_ms,updated_at_ms) VALUES(?,?,?,'docker',?,?,?,'enabled',?,?)",
        [
          node,
          machine,
          "Docker Engine · " + engine.engineId,
          binding.id,
          binding.runtime,
          machine,
          now,
          now,
        ],
      );
      await db.run(
        "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,observed_state,ownership_json,created_at_ms) SELECT ?,'infrastructure',?,?,?,id,1,'present','running','{}',? FROM image_artifacts LIMIT 1",
        [allocation, machine, node, binding.runtime, now],
      );
      await db.run(
        "INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms) VALUES(?,?,?,'committed',500,256,0,?)",
        [randomUUID(), allocation, machine, now],
      );
      const inventory = new SQLiteMachineNodeStore(db, () => now);
      const readTopology = async () =>
        (await inventory.listMachineDependencies()).find(
          (entry) => entry.machineId === machine,
        )!;
      const beforeReturn = await readTopology();
      expect(
        beforeReturn.dependencyTree.find((entry) => entry.id === node),
      ).toMatchObject({ name: "Docker Engine", status: { phase: "running" } });
      expect(
        beforeReturn.nodes.find((entry) => entry.id === node)?.observedHealth,
      ).toBe("unknown");
      const store = new SQLiteEngineRetirementStore(db);
      const retire = vi
        .fn<() => Promise<"retry" | "removed">>()
        .mockResolvedValueOnce("retry")
        .mockResolvedValue("removed");
      const service = new EngineRetirementService(store, { retire }, () => now);
      expect(await store.engines(machine)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: node,
            installed: ownedByHitchlet,
            canUninstall: true,
          }),
          expect.objectContaining({ id: sibling, canUninstall: false }),
        ]),
      );
      const started = await service.start(node, users.adminId, action);
      expect(started).toMatchObject({
        phase: "draining",
        pendingAllocations: 1,
      });
      expect(await service.start(node, users.adminId, action)).toEqual(started);
      if (action === "uninstall")
        await expect(
          service.start(node, users.adminId, "detach"),
        ).rejects.toThrow();
      expect(
        await db.get("SELECT admission FROM nodes WHERE id=?", [node]),
      ).toEqual({ admission: "draining" });
      expect(
        await db.get("SELECT admission FROM machines WHERE id=?", [machine]),
      ).toEqual({ admission: "enabled" });
      await service.reconcile();
      expect(retire).not.toHaveBeenCalled();
      await db.run(
        "UPDATE allocations SET desired_state='absent',observed_state='absent',cleanup_status='complete' WHERE id=?",
        [allocation],
      );
      await service.reconcile();
      expect(retire).not.toHaveBeenCalled();
      await db.run(
        "UPDATE capacity_claims SET state='released',released_at_ms=? WHERE allocation_id=?",
        [now, allocation],
      );
      await service.reconcile();
      if (action === "uninstall") {
        expect(await service.read(node)).toMatchObject({
          phase: "waiting_for_device",
          pendingAllocations: 0,
        });
        expect(retire).toHaveBeenCalledExactlyOnceWith(
          enrollment,
          engine.engineId,
          started.id,
        );
        now += 6_000;
        await service.reconcile();
      } else {
        expect(started.action).toBe("detach");
        expect(retire).not.toHaveBeenCalled();
      }
      expect(await service.read(node)).toMatchObject({
        phase: "retired",
        disposition: action === "uninstall" ? "removed" : "detached",
      });
      expect(
        await db.get("SELECT enabled FROM provider_connections WHERE id=?", [
          binding.id,
        ]),
      ).toEqual({ enabled: 0n });
      expect(
        await db.get(
          "SELECT n.admission,c.enabled FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id WHERE n.id=?",
          [sibling],
        ),
      ).toEqual({ admission: "enabled", enabled: 1n });
      expect(
        await db.get(
          "SELECT state FROM capacity_claims WHERE allocation_id=?",
          [siblingAllocation],
        ),
      ).toEqual({ state: "committed" });
      const afterReturn = await readTopology();
      expect(
        afterReturn.dependencyTree.some((entry) => entry.id === node),
      ).toBe(false);
      expect(
        afterReturn.dependencyTree.some((entry) => entry.id === sibling),
      ).toBe(true);
      await connect.connectDockerOverDevice(enrollment, machine, engine);
      expect(await service.read(node)).toBeNull();
      expect(
        (await readTopology()).dependencyTree.some(
          (entry) => entry.id === node,
        ),
      ).toBe(true);
      expect(
        await db.get("SELECT admission FROM nodes WHERE id=?", [node]),
      ).toEqual({ admission: "disabled" });
      const rebound = await db.get(
        "SELECT enabled,current_revision_id FROM provider_connections WHERE id=?",
        [binding.id],
      );
      expect(rebound).toEqual({
        enabled: 1n,
        current_revision_id: expect.any(String),
      });
      expect(rebound?.current_revision_id).not.toBe(binding.revision);
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
