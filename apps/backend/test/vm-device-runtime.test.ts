import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { hostEnrollmentSecretRef } from "@hitchlet/inventory";
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import { DeviceChannelStateSchema } from "@hitchlet/contracts/admin";
import { openStorage } from "@hitchlet/sqlite";
import {
  SQLiteOperationStore,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteHostEnrollmentStore,
  SQLiteHostRetirementStore,
  SQLiteLegacySshHandoffStore,
} from "@hitchlet/sqlite/inventory";
import { buildApp } from "../src/bootstrap/app.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";
import { DeviceChannels } from "../src/bootstrap/device-channels.js";
import { DeviceVmRuntime } from "../src/bootstrap/providers/runtime/device-vm-runtime.js";

import { LegacySshHandoff } from "../src/workflows/manage-platform/legacy-ssh-handoff.js";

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
it.each([
  ...runtimes.flatMap((runtime) =>
    [false, true].map((adopt) => ({
      ...runtime,
      adopt,
      legacy: false,
      manualCleanup: false,
    })),
  ),
  { ...runtimes[1], adopt: true, legacy: true, manualCleanup: false },
  { ...runtimes[1], adopt: true, legacy: true, manualCleanup: true },
])(
  "keeps the original $backend VM binding during cutover and force recovery (adoption=$adopt, legacy SSH=$legacy, manual cleanup=$manualCleanup)",
  async ({ backend, os, facts, adopt, legacy, manualCleanup }) => {
    const directory = await mkdtemp(
      join(tmpdir(), "hitchlet-vm-device-runtime-"),
    );
    const storage = await openStorage(directory);
    const users = await initializeSimulatorLedger(storage);
    const channels = new DeviceChannels();
    const runtime = new DeviceVmRuntime(storage, channels);
    const key = join(directory, "secrets.key");
    await writeFile(key, randomBytes(32), { mode: 0o600 });
    const secrets = await LocalSecretStore.open(directory, key);
    const app = await buildApp(
      loadConfig({
        DATA_DIR: directory,
        GUI_DIR: directory,
        HITCHLET_ENROLLMENT_ORIGIN: "http://hitchlet.test",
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
      backends: [],
      addresses: [],
      collectedAt: new Date().toISOString(),
    };

    let socket: WebSocket | undefined;
    let replacementSocket: WebSocket | undefined;
    let reconcileRetiredLegacy: (() => Promise<void>) | undefined;
    try {
      const address = (
        await app.listen({ host: "127.0.0.1", port: 0 })
      ).replace("http:", "ws:");
      let deviceHeaders = { authorization: "Bearer " + credential };
      socket = await app.injectWS("/v1/devices/connect", {
        headers: deviceHeaders,
      });
      const hello = once(socket, "message");
      socket.send(
        JSON.stringify({
          type: "hello",
          identity: randomUUID(),
          commands: [backend + ".facts", backend + ".action"],
          inventory,
        }),
      );
      const [helloBytes] = await hello;
      const state = DeviceChannelStateSchema.parse(
        JSON.parse(String(helloBytes)),
      );
      if (state.type !== "state") throw new Error("Device enrollment failed");
      const deviceMachineId = state.machineId;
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
      const sshEnrollment = randomUUID();
      const sshIdentity = randomUUID();
      const sshAccount = {
        username: "hitchlet",
        platform: "windows",
        principal: "S-1-5-21-456",
        marker: randomUUID(),
      };
      const sshKey = new HostEnrollmentSshConnection().generateKeyPair();
      const oldRef = hostEnrollmentSecretRef(sshEnrollment);
      if (legacy) {
        await secrets.getOrCreate(oldRef, () => JSON.stringify(sshKey));
        await storage.run(
          "INSERT INTO host_enrollments(id,host_identity,attachment_json,machine_id,snapshot_json) VALUES(?,?,?,?,?)",
          [
            sshEnrollment,
            sshIdentity,
            JSON.stringify({
              identity: sshIdentity,
              name: "Old Windows host",
              host: "192.0.2.3",
              port: 22,
              hostKey: "ssh-ed25519 AAAAAAAA",
              account: sshAccount,
            }),
            machineId,
            JSON.stringify({ ...inventory, name: "Old Windows host" }),
          ],
        );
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
      expect(await list()).toEqual([
        {
          ...listed,
          transport: "device",
          ...(legacy ? { sshHandoff: "waiting" } : {}),
        },
      ]);
      if (legacy) {
        const enrollmentStore = new SQLiteHostEnrollmentStore(storage);
        expect(await enrollmentStore.find(sshEnrollment)).toMatchObject({
          retirement: "retired",
          machineId: null,
        });
        const cleanupChannel = new DeviceChannels();
        let confirmed = false;
        const cleanup = vi
          .spyOn(cleanupChannel, "call")
          .mockImplementation(async (target, command, _signal, options) => {
            expect(target).toBe(enrollment.id);
            expect(command(randomUUID()).type).toBe("host.legacy_ssh_cleanup");
            expect(options.request).toMatchObject({
              identity: sshIdentity,
              account: sshAccount,
              publicKeys: [sshKey.publicKey],
            });
            return options.decode({
              phase: confirmed ? "completed" : "waiting",
            });
          });
        let checkAt = Date.now() + 50_000;
        const handoff = new LegacySshHandoff(
          new SQLiteLegacySshHandoffStore(storage),
          new SQLiteHostRetirementStore(storage),
          cleanupChannel,
          secrets,
          () => undefined,
          () => checkAt,
        );
        expect((await app.inject("/join/CleanMachine.sh")).statusCode).toBe(
          200,
        );
        expect((await app.inject("/join/RegisterMachine.sh")).statusCode).toBe(
          404,
        );
        if (manualCleanup) {
          reconcileRetiredLegacy = async () => {
            checkAt += 60_000;
            await handoff.reconcile();
            expect(cleanup).not.toHaveBeenCalled();
            expect(
              await storage.get(
                "SELECT state,json_extract(result_json,'$.phase') AS phase FROM operations WHERE kind='host.legacy_ssh_handoff' AND machine_id=?",
                [machineId],
              ),
            ).toEqual({ state: "succeeded", phase: "manual_cleanup" });
            expect(
              await secrets.get(oldRef).then(
                () => true,
                () => false,
              ),
            ).toBe(false);
            expect(
              (
                await app.inject({
                  method: "POST",
                  url: "/v1/host-enrollments/retired-grants",
                  headers: { "content-type": "text/plain" },
                  payload: sshIdentity,
                })
              ).body,
            ).toContain(sshKey.publicKey);
          };
        } else {
          await handoff.reconcile();
          expect(cleanup).toHaveBeenCalledTimes(1);
          expect(await secrets.get(oldRef)).toBe(JSON.stringify(sshKey));
          const fallback = await app.inject({
            method: "POST",
            url: "/v1/host-enrollments/retired-grants",
            headers: { "content-type": "text/plain" },
            payload: sshIdentity,
          });
          expect(fallback.statusCode).toBe(200);
          expect(fallback.body).toContain(sshKey.publicKey);
          confirmed = true;
          checkAt += 60_000;
          await handoff.reconcile();
          await expect(secrets.get(oldRef)).rejects.toThrow();
          expect(await list()).toEqual([
            { ...listed, transport: "device", sshHandoff: "completed" },
          ]);
        }
      }
      expect((await (adopt ? post() : switchUsing(namespace))).json()).toEqual({
        connectionRevisionId,
      });
      if (adopt) {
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
        const credentialHash = createHash("sha256")
          .update(credential)
          .digest("hex");
        expect(
          await host.syncDevice(enrollment.id, credentialHash, reconnectAt),
        ).toMatchObject({ cleanupOnly: true, machineId });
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
          backend,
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
        await reconcileRetiredLegacy?.();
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
