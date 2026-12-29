import { fixtureSeedLogto } from "./fixtures/logto.js";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import WebSocket from "ws";
import {
  DeviceChannelStateSchema,
  type DeviceHyperVRole,
} from "@hitchlet/contracts/admin";
import { openStorage } from "@hitchlet/sqlite";
import {
  SQLiteOperationStore,
  SQLiteProviderConnectionStore,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteHostEnrollmentStore,
  SQLiteHostRetirementStore,
} from "@hitchlet/sqlite/inventory";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";
import { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import { DeviceVmRuntime } from "../src/bootstrap/providers/runtime/device-vm-runtime.js";

const runtimes = [
  {
    backend: "tart",
    os: "macos",
    facts: {
      tartVersion: "tart fixture",
      hostOS: "macos",
      hostArch: "arm64",
      hostCpuCount: 12,
      hostMemoryBytes: 16 * 1024 ** 3,
      templates: [],
    },
  },
  {
    backend: "hyperv",
    os: "windows",
    facts: {
      available: true,
      hostArchitecture: "amd64",
      implementedOperations: ["inspect", "destroy"],
      hostOS: "windows",
      templates: [],
    },
  },
] as const;
it.each(
  runtimes.flatMap((runtime) =>
    [false, true].map((adopt) => ({ ...runtime, adopt })),
  ),
)(
  "keeps the original $backend VM binding during cutover and force recovery (adoption=$adopt)",
  async ({ backend, os, facts, adopt }) => {
    const directory = await mkdtemp(
      join(tmpdir(), "hitchlet-vm-device-runtime-"),
    );
    const storage = await openStorage(directory);
    const users = await fixtureSeedLogto(
      storage,
      directory,
      await initializeSimulatorLedger(storage),
    );
    const channels = new DeviceChannels();
    const runtime = new DeviceVmRuntime(
      new SQLiteProviderConnectionStore(storage),
      channels,
    );
    const key = join(directory, "secrets.key");
    await writeFile(key, randomBytes(32), { mode: 0o600 });
    const secrets = await LocalSecretStore.open(directory, key);
    const app = await buildApp(
      loadConfig({
        DATA_DIR: directory,
        HITCHLET_LOGTO_FILE: users.logto.configFile,
        GUI_DIR: directory,
        HITCHLET_ENROLLMENT_ORIGIN: "http://hitchlet.test",
        HITCHLET_DEVICE_INSECURE_WS: "true",
        HITCHLET_DEVICE_BIN_DIR: directory,
        LOG_LEVEL: "silent",
      }),
      { storage, secrets, deviceChannels: channels, deviceVmRuntime: runtime },
    );
    const headers = { authorization: "Bearer " + users.adminToken };
    const credential = randomBytes(32).toString("base64url");

    const inventory = {
      name: backend + "-fixture",
      os,
      architecture: os === "macos" ? "arm64" : "amd64",
      version: "fixture",
      cpu: "fixture",
      logicalCpu: 4,
      memoryMiB: 4096,
      diskMiB: 8192,
      backends: backend === "hyperv" ? ["hyperv"] : [],
      addresses: [],
      collectedAt: new Date().toISOString(),
    };

    let socket: WebSocket | undefined;
    let replacementSocket: WebSocket | undefined;
    try {
      const address = (
        await app.listen({ host: "127.0.0.1", port: 0 })
      ).replace("http:", "ws:");
      let deviceHeaders = { authorization: "Bearer " + credential };
      const deviceIdentity = randomUUID();
      const connect = async () => {
        const connection = await app.injectWS("/v1/devices/connect", {
          headers: deviceHeaders,
        });
        const reply = once(connection, "message", {
          signal: AbortSignal.timeout(2000),
        });
        connection.send(
          JSON.stringify({
            type: "hello",
            identity: deviceIdentity,
            commands: [backend + ".facts", backend + ".action"],
            ...(backend === "hyperv"
              ? {
                  hypervRole: "unobserved",
                  inventory: { ...inventory, backends: [] },
                }
              : { inventory }),
          }),
        );
        const state = DeviceChannelStateSchema.parse(
          JSON.parse(String((await reply)[0])),
        );
        if (state.type !== "state") {
          connection.terminate();
          throw new Error("Device enrollment failed");
        }
        return { connection, state };
      };
      const first = await connect();
      socket = first.connection;
      const deviceMachineId = first.state.machineId;
      if (backend === "hyperv") {
        const host = new SQLiteHostEnrollmentStore(storage);
        const backends = async () =>
          (await host.deviceInventory(deviceMachineId))?.snapshot.backends;
        expect(await backends()).toEqual([]);
        const reply = once(socket, "message", {
          signal: AbortSignal.timeout(2000),
        });
        socket.send(JSON.stringify({ type: "sync", hypervRole: "enabled" }));
        await reply;
        expect(await backends()).toEqual(["hyperv"]);
        const replaced = once(socket, "close", {
          signal: AbortSignal.timeout(2000),
        });
        const resumed = await connect();
        socket = resumed.connection;
        expect(resumed.state).toEqual(first.state);
        await replaced;
        expect(await backends()).toEqual(["hyperv"]);
      }
      const machineId = adopt ? randomUUID() : deviceMachineId;
      let control = socket;
      const enrollment = await storage.get<{ id: string }>(
        "SELECT id FROM host_enrollments WHERE machine_id=?",
        [deviceMachineId],
      );
      if (!enrollment) throw new Error("Missing device enrollment");

      const now = Date.now();
      const identity = randomUUID(),
        namespace = randomUUID(),
        connection = randomUUID(),
        frozen = randomUUID();
      const node = randomUUID(),
        allocation = randomUUID(),
        provision = randomUUID(),
        nativeId = backend === "tart" ? "owned-fixture-vm" : randomUUID();
      if (adopt) {
        await storage.batchTransaction([
          {
            kind: "run",
            sql: "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,admission,observed_power,created_at_ms,updated_at_ms) SELECT ?,'Original VM host','local','shared',host_os,architecture,'enabled','on',?,? FROM machines WHERE id=?",
            params: [machineId, now, now, deviceMachineId],
          },
          {
            kind: "run",
            sql: "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,12000,16384,65536,?,?)",
            params: [machineId, machineId, now, now],
          },
          {
            kind: "run",
            sql: "INSERT INTO system_profiles(scope,resource_id,enabled,interval_seconds,release_json,revision) VALUES('host',?,1,8,'null',1)",
            params: [deviceMachineId],
          },
        ]);
      }
      await storage.batchTransaction([
        {
          kind: "run",
          sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,?,?,?,?)",
          params: [identity, backend, backend + "_host", namespace, now],
        },
        {
          kind: "run",
          sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?)",
          params: [connection, backend, identity, now, now],
        },
        {
          kind: "run",
          sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,?,?,'{}',?,?,'{}',?)",
          params: [
            frozen,
            connection,
            "https://old-runtime.test",
            "old-runtime",
            identity,
            now,
            now,
          ],
        },
        {
          kind: "run",
          sql: "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
          params: [frozen, connection],
        },
        {
          kind: "run",
          sql: "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,created_at_ms,updated_at_ms) VALUES(?,?,?, ?,?,?,?,'enabled',?,?)",
          params: [
            node,
            machineId,
            backend,
            backend,
            connection,
            identity,
            machineId,
            now,
            now,
          ],
        },
        {
          kind: "run",
          sql: "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,observed_state,ownership_json,created_at_ms) SELECT ?,'infrastructure',?,?,?,id,1,'present','running','{}',? FROM image_artifacts LIMIT 1",
          params: [allocation, machineId, node, identity, now],
        },
        {
          kind: "run",
          sql: "INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms) VALUES(?,?,?,'committed',500,256,0,?)",
          params: [randomUUID(), allocation, machineId, now],
        },
        {
          kind: "run",
          sql: "INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,created_at_ms,updated_at_ms) SELECT ?,a.id,a.runtime_identity_id,?,a.image_artifact_id,1,1,i.controller_epoch,'allocation.provision','create',?,'succeeded',?,json_object('executionMode',?,'purpose',a.purpose),?,?,? FROM allocations a CROSS JOIN installations i WHERE a.id=?",
          params: [
            provision,
            frozen,
            allocation + ":create",
            "a".repeat(64),
            backend,
            now,
            now,
            now,
            allocation,
          ],
        },
      ]);

      if (adopt) {
        await storage.run(
          "INSERT INTO managed_resources(id,allocation_id,node_id,generation,kind,provider_id,ownership,ownership_json,cleanup_policy,observed_state) VALUES(?,?,?,1,'vm',?,'owned','{}','destroy','present')",
          [randomUUID(), allocation, node, nativeId],
        );
      }

      async function respond(operation: {
        type: string;
        namespace?: string;
        vmNativeId?: string;
        absent?: boolean;
        previousFence?: boolean;
        beforeResponse?: () => Promise<unknown>;
      }) {
        const signal = AbortSignal.timeout(2000);
        const [bytes] = await once(control, "message", { signal }).catch(
          (error: unknown) => {
            throw new Error("Fixture did not receive " + operation.type, {
              cause: error,
            });
          },
        );
        const frame: { type: string; id: string } = JSON.parse(String(bytes));
        expect(frame.type).toBe(backend + "." + operation.type);
        const stream = new WebSocket(
          address + "/v1/devices/streams/" + frame.id,
          { headers: deviceHeaders },
        );
        try {
          const [requestBytes, binary] = await once(stream, "message", {
            signal,
          });
          expect(binary).toBe(true);
          const envelope = JSON.parse(String(requestBytes));
          expect(envelope.nativeRuntimeNamespaceId).toBe(namespace);
          const request = envelope.request;
          const owner = operation.previousFence
            ? {
                ...request.action.identity,
                controlVersion: request.action.identity.controlVersion - 1,
              }
            : request.action?.identity;
          const inspection = operation.vmNativeId
            ? backend === "tart"
              ? {
                  presence: "present",
                  identity: owner,
                  vmName: operation.vmNativeId,
                  state: "running",
                  resources: { cpus: 2, memoryMiB: 2048 },
                  bootstrapStatus: "not_requested",
                  network: {
                    backend: "softnet",
                    status: "unknown",
                    identity: owner,
                    reason: "fixture",
                    observedAt: new Date().toISOString(),
                  },
                }
              : {
                  presence: "present",
                  identity: owner,
                  inventoryComplete: true,
                  bootstrapStatus: "pending",
                  vm: {
                    id: operation.vmNativeId,
                    owner: "fixture",
                    directory: "C:\\Hitchlet\\fixture",
                    configurationPath: "C:\\Hitchlet\\fixture\\image.vmcx",
                    diskPaths: [],
                    cpus: 2,
                    memoryMiB: 2048,
                    dynamicMemory: false,
                    generation: 2,
                    state: "running",
                    switchNames: [],
                    dynamicMac: false,
                    ipv4: [],
                  },
                }
            : operation.absent
              ? backend === "tart"
                ? {
                    presence: "absent",
                    identity: owner,
                    inventoryCompleteness: "complete",
                  }
                : {
                    presence: "absent",
                    identity: owner,
                    inventoryComplete: true,
                    bootstrapStatus: "pending",
                  }
              : undefined;
          const body = operation.namespace
            ? {
                ...request,
                facts: {
                  ...facts,
                  nativeRuntimeNamespaceId: operation.namespace,
                },
              }
            : inspection
              ? {
                  requestNonce: request.requestNonce,
                  installationId: request.installationId,
                  runtimeIdentityId: request.runtimeIdentityId,
                  result: inspection,
                }
              : { inspected: true };
          await operation.beforeResponse?.();
          stream.send(Buffer.from(JSON.stringify({ status: 200, body })));
          stream.close(1000);
          return request;
        } catch (error) {
          stream.terminate();
          throw error;
        }
      }

      const url =
        "/v1/provider-connections/" + connection + "/device-transport";
      expect(
        (await app.inject({ method: "POST", url, payload: { machineId } }))
          .statusCode,
      ).toBe(401);
      const listUrl = "/v1/machines/" + machineId + "/vm-device-transports";
      expect((await app.inject({ url: listUrl })).statusCode).toBe(401);
      expect(
        (
          await app.inject({
            url: "/v1/machines/" + randomUUID() + "/vm-device-transports",
            headers,
          })
        ).json(),
      ).toEqual([]);
      const listed = {
        connectionId: connection,
        name: backend,
        backendKind: backend,
        channel: "ready",
      };
      const list = async () =>
        (await app.inject({ url: listUrl, headers })).json();
      const expectedBefore = adopt
        ? {
            ...listed,
            channel: "offline",
            transport: "http",
            adoptableDevices: [
              {
                enrollmentId: enrollment.id,
                machineId: deviceMachineId,
                name: backend + "-fixture",
                channel: "ready",
              },
            ],
          }
        : { ...listed, transport: "http" };
      if (adopt)
        await storage.run(
          "UPDATE machines SET management_json=json_set(management_json,'$.deviceBindingRequired',json('true')) WHERE id=?",
          [machineId],
        );
      const post = () =>
        app.inject({
          method: "POST",
          url,
          headers,
          payload: {
            machineId,
            ...(adopt ? { adoptEnrollmentId: enrollment.id } : {}),
          },
        });
      expect(await list()).toEqual([expectedBefore]);

      async function switchUsing(
        nativeNamespace: string,
        vmNativeId?: string,
        beforeResponse?: () => Promise<unknown>,
      ) {
        const read = (async () => {
          const request = await respond({
            type: "facts",
            namespace: nativeNamespace,
          });
          expect(request).toMatchObject({ runtimeIdentityId: identity });
          if (vmNativeId) {
            const inspected = await respond({
              type: "action",
              vmNativeId,
              ...(beforeResponse ? { beforeResponse } : {}),
            });
            expect(inspected.action).toMatchObject({
              kind: "inspect",
              identity: {
                allocationId: allocation,
                connectionRevisionId: frozen,
                operationId: provision,
              },
            });
          }
        })();
        const [, response] = await Promise.all([read, post()]);
        return response;
      }

      expect((await switchUsing(randomUUID())).statusCode).toBe(409);
      expect(await runtime.forRevision(frozen, backend)).toBeUndefined();
      expect(await list()).toEqual([expectedBefore]);
      if (adopt) {
        const hold = randomUUID();
        await storage.run(
          "INSERT INTO holds(id,machine_id,kind,reason,created_at_ms) VALUES(?,?,'manual','in use',?)",
          [hold, deviceMachineId, now],
        );
        expect((await post()).statusCode).toBe(404);
        await storage.run("DELETE FROM holds WHERE id=?", [hold]);
        expect(
          (
            await switchUsing(
              namespace,
              backend === "tart" ? "other-vm" : randomUUID(),
            )
          ).statusCode,
        ).toBe(409);
        expect(
          await storage.get(
            "SELECT machine_id FROM host_enrollments WHERE id=?",
            [enrollment.id],
          ),
        ).toEqual({ machine_id: deviceMachineId });
      }
      if (adopt) {
        const stale = await switchUsing(namespace, nativeId, () =>
          storage.run(
            "UPDATE allocations SET control_version=control_version+1 WHERE id=?",
            [allocation],
          ),
        );
        expect(stale.statusCode).toBe(412);
        expect(await list()).toEqual([expectedBefore]);
      }
      const switched = await switchUsing(
        namespace,
        adopt ? nativeId : undefined,
      );
      expect(switched.statusCode).toBe(200);
      const { connectionRevisionId } = switched.json<{
        connectionRevisionId: string;
      }>();
      expect(connectionRevisionId).not.toBe(frozen);
      expect(await list()).toEqual([{ ...listed, transport: "device" }]);
      if (backend === "hyperv") {
        const phase = async () => {
          const response = await app.inject({ url: "/v1/machines", headers });
          expect(response.statusCode).toBe(200);
          const machines = response.json<
            {
              machineId: string;
              dependencyTree: { id: string; status?: { phase: string } }[];
            }[]
          >();
          return machines
            .find((m) => m.machineId === machineId)
            ?.dependencyTree.find((entry) => entry.id === node)?.status?.phase;
        };
        expect(await phase()).toBe("running");
        const sync = async (
          backends?: string[],
          hypervRole?: DeviceHyperVRole,
        ) => {
          const reply = once(control, "message");
          const engines = backends ? { backends } : undefined;
          control.send(JSON.stringify({ type: "sync", engines, hypervRole }));
          await reply;
        };
        const clocks = () =>
          storage.get<{ engines: bigint; role: bigint | number | null }>(
            `SELECT json_extract(snapshot_json,'$.enginesObservedAtMs') AS engines,
                  json_extract(snapshot_json,'$.hypervObservedAtMs') AS role
             FROM host_enrollments WHERE id=?`,
            [enrollment.id],
          );
        const confirmed = await clocks();
        expect(Number(confirmed?.role)).toBeGreaterThan(0);
        await sync([], "unobserved");
        expect(await phase()).toBe("running");
        const pending = await clocks();
        expect(pending?.role).toBe(confirmed?.role);
        await sync(undefined, "enabled");
        expect(await phase()).toBe("running");
        expect((await clocks())?.engines).toBe(pending?.engines);

        await storage.run(
          "UPDATE host_enrollments SET snapshot_json=json_set(snapshot_json,'$.hypervObservedAtMs',?) WHERE id=?",
          [Date.now() - 121_000, enrollment.id],
        );
        await sync([], "unobserved");
        expect(await phase()).toBe("awaiting_confirmation");
        const engines = await app.inject({
          url: "/v1/machines/" + machineId + "/engines",
          headers,
        });
        expect(engines.statusCode).toBe(200);
        expect(engines.json()).toMatchObject({
          installOptions: [{ provider: "hyperv", hypervRole: "unobserved" }],
          instances: [
            {
              provider: "hyperv",
              state: "attached",
              canAdopt: false,
              nodes: [{ id: node, active: true }],
            },
          ],
        });
        expect(await list()).toEqual([{ ...listed, transport: "device" }]);
        const snapshot = () =>
          new SQLiteHostEnrollmentStore(storage).deviceInventory(machineId);
        expect((await snapshot())?.snapshot.backends).toContain("hyperv");
        await sync(undefined, "enabled");
        expect(await phase()).toBe("running");
        await sync(undefined, "disabled");
        expect(await phase()).toBe("awaiting_confirmation");
        expect((await snapshot())?.snapshot.backends).not.toContain("hyperv");

        await sync(["hyperv"]);
        expect(await phase()).toBe("awaiting_confirmation");
        expect((await snapshot())?.snapshot.backends).not.toContain("hyperv");
        await sync(undefined, "enabled");
        expect(await phase()).toBe("running");
      }
      expect((await (adopt ? post() : switchUsing(namespace))).json()).toEqual({
        connectionRevisionId,
      });
      if (adopt) {
        expect(
          await storage.get(
            "SELECT json_extract(management_json,'$.deviceBindingRequired') AS pending FROM machines WHERE id=?",
            [machineId],
          ),
        ).toEqual({ pending: null });
        expect(
          await storage.get("SELECT id FROM machines WHERE id=?", [
            deviceMachineId,
          ]),
        ).toBeUndefined();
        expect(
          await storage.get(
            "SELECT total_cpu_millis FROM capacity_pools WHERE id=?",
            [machineId],
          ),
        ).toEqual({ total_cpu_millis: 12_000n });
        expect(
          await storage.get(
            "SELECT pool_id,state FROM capacity_claims WHERE allocation_id=?",
            [allocation],
          ),
        ).toEqual({ pool_id: machineId, state: "committed" });
        expect(
          await storage.get(
            "SELECT interval_seconds FROM system_profiles WHERE scope='host' AND resource_id=?",
            [machineId],
          ),
        ).toEqual({ interval_seconds: 8n });
        expect(
          await storage.all(
            "SELECT target_id FROM audit_entries WHERE action='host.vm_device_adopted'",
          ),
        ).toEqual([{ target_id: machineId }]);
        const synced = once(control, "message", {
          signal: AbortSignal.timeout(2000),
        });
        control.send(JSON.stringify({ type: "sync" }));
        expect(
          DeviceChannelStateSchema.parse(JSON.parse(String((await synced)[0]))),
        ).toMatchObject({ machineId, type: "state" });
      }

      const retire = await app.inject({
        method: "POST",
        url: "/v1/machines/" + machineId + "/retire",
        headers,
        payload: { mode: "force" },
      });
      expect(retire.json()).toMatchObject({
        state: "retired",
        pendingAllocations: 1,
      });
      const retirement = new SQLiteHostRetirementStore(storage);
      const cleanup = () =>
        storage.all(
          "SELECT connection_revision_id AS revision, json_extract(intent_json,'$.executionMode') AS mode FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
          [allocation],
        );
      await retirement.resumeRecoveredNativeCleanup(now);
      expect(await cleanup()).toEqual([]);

      const reconnectAt = Date.now() + 1000;
      let replacementMachineId: string | undefined;
      if (!adopt) {
        const host = new SQLiteHostEnrollmentStore(storage);
        const prior = await host.deviceInventory(machineId);
        expect(
          await host.syncDevice(
            enrollment.id,
            reconnectAt,
            undefined,
            undefined,
            undefined,
            backend === "hyperv" ? "disabled" : undefined,
          ),
        ).toMatchObject({ cleanupOnly: true, machineId });
        expect((await host.deviceInventory(machineId))?.snapshot).toEqual(
          prior?.snapshot,
        );
      } else {
        control.terminate();
        deviceHeaders = {
          authorization: "Bearer " + randomBytes(32).toString("base64url"),
        };
        replacementSocket = await app.injectWS("/v1/devices/connect", {
          headers: deviceHeaders,
        });
        control = replacementSocket;
        const hello = once(control, "message", {
          signal: AbortSignal.timeout(2000),
        });
        control.send(
          JSON.stringify({
            type: "hello",
            identity: randomUUID(),
            commands: [backend + ".facts", backend + ".action"],
            inventory: { ...inventory, name: "Replacement" },
          }),
        );
        const replacement = DeviceChannelStateSchema.parse(
          JSON.parse(String((await hello)[0])),
        );
        if (replacement.type !== "state")
          throw new Error("Missing replacement identity");
        replacementMachineId = replacement.machineId;
        expect(replacementMachineId).not.toBe(machineId);
        const replacementList = () =>
          app.inject({
            url:
              "/v1/machines/" + replacementMachineId + "/vm-device-transports",
            headers,
          });
        expect((await replacementList()).json()).toEqual([
          {
            ...listed,
            name: "Original VM host · " + backend,
            transport: "pending",
            cleanupOnly: true,
          },
        ]);
        const bind = () =>
          app.inject({
            method: "POST",
            url,
            headers,
            payload: { machineId: replacementMachineId },
          });
        const wrongFacts = respond({ type: "facts", namespace: randomUUID() });
        expect((await bind()).statusCode).toBe(409);
        await wrongFacts;
        const retiredAllocation = await storage.get<{
          control_version: bigint;
        }>("SELECT control_version FROM allocations WHERE id=?", [allocation]);
        if (!retiredAllocation) throw new Error("Missing retired allocation");
        const verifyVm = async (
          inspection:
            | { vmNativeId: string; previousFence?: boolean }
            | { absent: true },
        ) => {
          const action = respond({ type: "facts", namespace }).then(() =>
            respond({ type: "action", ...inspection }),
          );
          const result = await bind();
          if (![200, 409].includes(result.statusCode)) {
            throw new Error("Unexpected bind result " + result.body);
          }
          expect(await action).toMatchObject({
            action: {
              kind: "inspect",
              identity: {
                allocationId: allocation,
                connectionRevisionId: frozen,
                operationId: provision,
                controlVersion: Number(retiredAllocation.control_version),
              },
            },
          });
          return result;
        };
        expect(
          (
            await verifyVm({
              vmNativeId: backend === "tart" ? "another-vm" : randomUUID(),
            })
          ).statusCode,
        ).toBe(409);
        expect(await cleanup()).toEqual([]);
        expect(
          await storage.get(
            "SELECT total_cpu_millis AS cpu FROM capacity_pools WHERE machine_id=?",
            [replacementMachineId],
          ),
        ).toEqual({ cpu: 4000n });
        const bound = await verifyVm(
          backend === "tart"
            ? { vmNativeId: nativeId, previousFence: true }
            : { absent: true },
        );
        expect(bound.statusCode, bound.body).toBe(200);
        const newRevision = bound.json().connectionRevisionId;
        expect((await bind()).json()).toEqual({
          connectionRevisionId: newRevision,
        });
        expect((await replacementList()).json()).toMatchObject([
          {
            ...listed,
            transport: "device",
            cleanupOnly: true,
            name: "Original VM host · " + backend,
          },
        ]);
        expect(
          await storage.get(
            "SELECT enabled,current_revision_id AS revision FROM provider_connections WHERE id=?",
            [connection],
          ),
        ).toEqual({ enabled: 0n, revision: newRevision });
        expect(
          await storage.get(
            "SELECT total_cpu_millis AS cpu,total_memory_mib AS memory FROM capacity_pools WHERE machine_id=?",
            [replacementMachineId],
          ),
        ).toEqual({ cpu: 3500n, memory: 3840n });
        await expect(runtime.forRevision(frozen, backend)).rejects.toThrow(
          "cleanup only",
        );
      }

      await retirement.resumeRecoveredNativeCleanup(reconnectAt);
      await retirement.resumeRecoveredNativeCleanup(reconnectAt);
      expect(await cleanup()).toEqual([{ revision: frozen, mode: backend }]);
      expect(
        await storage.get(
          "SELECT state FROM capacity_claims WHERE allocation_id=?",
          [allocation],
        ),
      ).toEqual({ state: "quarantined" });

      const transport = await runtime.forRevision(frozen, backend, true);
      if (!transport)
        throw new Error("Missing cleanup transport for frozen lease");
      const path =
        backend === "tart" ? "/v1/tart/actions" : "/v1/hyperv/actions";
      await expect(
        transport.exchangeJson(path, { action: { kind: "reconcile" } }),
      ).rejects.toThrow("unavailable during cleanup");
      const receipt = respond({ type: "action" });
      await expect(
        transport.exchangeJson(path, { action: { kind: "inspect" } }),
      ).resolves.toEqual({ inspected: true });
      expect(await receipt).toEqual({ action: { kind: "inspect" } });
      expect(await list()).toEqual([]);
      if (replacementMachineId) {
        const installation = await storage.get<{
          installation_id: string;
          controller_epoch: bigint;
        }>(
          "SELECT installation_id,controller_epoch FROM installations WHERE singleton=1",
        );
        const pending = await storage.get<{ id: string }>(
          "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
          [allocation],
        );
        if (!installation || !pending)
          throw new Error("Missing recovery operation");
        const operations = new SQLiteOperationStore(storage, {
          [backend]: true,
        });
        const epoch = Number(installation.controller_epoch);
        const token = randomUUID();
        const claimed = await operations.claimOperation({
          operationId: pending.id,
          installationId: installation.installation_id,
          epoch,
          token,
          now: reconnectAt,
        });
        if (!claimed) throw new Error("Recovery cleanup could not be claimed");
        const bindings = new SQLiteRuntimeBindings(storage);
        const resolved = await bindings.vmCleanup(
          {
            installationId: installation.installation_id,
            runtimeIdentityId: identity,
            connectionRevisionId: frozen,
            allocationId: allocation,
            generation: claimed.generation,
            controlVersion: claimed.controlVersion,
            operationId: provision,
            purpose: "infrastructure",
          },
          {
            cleanupOperationId: claimed.id,
            createOperationId: provision,
            ownerToken: token,
            operationVersion: claimed.version,
          },
          epoch,
          reconnectAt,
        );
        expect(resolved).toMatchObject({
          runtimeIdentityId: identity,
          connectionRevisionId: frozen,
        });
        await operations.finishCleanup(
          {
            operationId: claimed.id,
            allocationId: allocation,
            generation: claimed.generation,
            ticketId: null,
            token,
            operationVersion: claimed.version,
            controlVersion: claimed.controlVersion,
            cleanupEvidence: { fixture: "native deletion verified" },
            now: reconnectAt,
          },
          null,
        );
        expect(
          await storage.get(
            "SELECT state FROM capacity_claims WHERE allocation_id=?",
            [allocation],
          ),
        ).toEqual({ state: "released" });
        expect(
          await storage.get(
            "SELECT total_cpu_millis AS cpu,total_memory_mib AS memory FROM capacity_pools WHERE machine_id=?",
            [replacementMachineId],
          ),
        ).toEqual({ cpu: 4000n, memory: 4096n });
      }
    } finally {
      replacementSocket?.terminate();
      socket?.terminate();
      await app.close();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
