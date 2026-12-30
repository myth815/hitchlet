import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  DeviceVmEngineRetireSchema,
  VmEngineSetupDeviceRequestSchema,
} from "@hitchlet/contracts/admin";
import { hyperVRuntimeFactsRequestSchema } from "@hitchlet/contracts/internal";
import { InventoryNodeRegistration } from "@hitchlet/inventory";
import { openStorage } from "@hitchlet/sqlite";
import { SQLiteEnergyStore } from "@hitchlet/sqlite/maintenance";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import {
  initializeSimulatorLedger,
  SQLiteManagementStore,
} from "@hitchlet/sqlite/administration";
import {
  SQLiteEngineEnvironmentStore,
  SQLiteEngineRetirementStore,
  SQLiteHostEnrollmentStore,
  SQLiteHostRetirementStore,
  SQLiteMachineNodeStore,
  SQLiteVmEngineSetupStore,
} from "@hitchlet/sqlite/inventory";
import { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import { DevicePower } from "../src/bootstrap/device-power.js";
import { createInventoryAdmin } from "../src/bootstrap/sqlite/inventory.js";
import { hyperVRuntimeFactsForRevision } from "../src/bootstrap/providers/runtime/runtime-credentials.js";
import { SmartPlugs } from "../src/bootstrap/smart-plugs.js";
import { EngineEnvironments } from "../src/workflows/manage-infrastructure/engine-environments.js";
import { EngineRetirementService } from "../src/workflows/manage-platform/engine-retirement.js";
import { VmEngineSetup } from "../src/workflows/manage-platform/vm-engine-setup.js";

it.each(["tart", "hyperv"] as const)(
  "rebinds the managed %s namespace only after host retirement and preserves the old node",
  async (provider) => {
    const directory = await mkdtemp(join(tmpdir(), "hitchlet-vm-rebind-"));
    const storage = await openStorage(directory);
    try {
      const users = await initializeSimulatorLedger(storage);
      const hosts = new SQLiteHostEnrollmentStore(storage);
      const retirement = new SQLiteHostRetirementStore(storage);
      const channels = new DeviceChannels();
      let namespace = randomUUID();
      let now = Date.now();
      const enroll = async () => {
        const { state, enrollmentId } = await hosts.connectDevice(
          randomUUID(),
          "a".repeat(64),
          {
            name: "VM host",
            os: provider === "tart" ? "macos" : "windows",
            architecture: provider === "tart" ? "arm64" : "amd64",
            version: "fixture",
            cpu: "fixture",
            logicalCpu: 4,
            memoryMiB: 8192,
            diskMiB: 8192,
            addresses: [],
            backends: [provider],
            collectedAt: new Date(now).toISOString(),
          },
          "VM host",
          now,
        );
        if (state.type !== "state" || !enrollmentId)
          throw new Error("Enrollment failed");
        return { machine: state.machineId, enrollmentId };
      };
      const original = await enroll();
      let marker: string | undefined;
      const requestedIds: string[] = [];
      vi.spyOn(channels, "call").mockImplementation(
        async (_target, _command, _signal, options) => {
          const request = VmEngineSetupDeviceRequestSchema.parse(
            options.request,
          );
          requestedIds.push(request.runtimeIdentityId);
          marker ??= request.runtimeIdentityId;
          return options.decode({
            phase: "ready",
            ownership: "managed",
            runtime: {
              managedByDevice: true,
              installationId: request.installationId,
              runtimeIdentityId: marker,
              nativeRuntimeNamespaceId: namespace,
            },
          });
        },
      );
      const inventory = new InventoryNodeRegistration(
        new SQLiteMachineNodeStore(storage),
        () => true,
        () => now,
        randomUUID,
      );
      const register = vi.fn(
        (input: Parameters<typeof inventory.register>[0]) =>
          inventory.register(input),
      );
      const createSetup = () =>
        new VmEngineSetup(
          new SQLiteVmEngineSetupStore(storage),
          channels,
          {
            async preparedFacts(_target, _platform, runtime) {
              expect(runtime.runtimeIdentityId).toBe(marker);
              return {
                nativeRuntimeNamespaceId: runtime.nativeRuntimeNamespaceId,
                hostCpuCount: 4,
                hostMemoryBytes: 8 * 1024 ** 3,
                ...(provider === "tart"
                  ? {
                      hostOS: "macos" as const,
                      hostArch: "arm64" as const,
                      tartVersion: "fixture",
                      templates: [],
                    }
                  : {
                      hostOS: "windows" as const,
                      hostArchitecture: "AMD64" as const,
                      hyperVVersion: "fixture",
                      available: true,
                      implementedOperations: [],
                    }),
              };
            },
          },
          register,
          () => now,
        );
      let setup = createSetup();
      const attempt = async (machine: string) => {
        await setup.start(machine, users.adminId);
        await setup.reconcile();
        return (await setup.read(machine)).operation;
      };
      const old = await attempt(original.machine);
      expect(old).toMatchObject({ phase: "ready", nodeId: expect.any(String) });
      const replacement = await enroll();
      const rejected = { phase: "failed", issue: "runtime_setup_failed" };
      expect(await attempt(replacement.machine)).toMatchObject(rejected);
      const archive = async (machineId: string) => {
        await retirement.start({
          actor: users.adminId,
          requestId: randomUUID(),
          machineId,
          mode: "normal",
          now,
          publicKeys: [],
          secretRefs: [],
        });
        await retirement.archive(machineId, now);
      };
      await archive(original.machine);
      expect(await attempt(replacement.machine)).toMatchObject(rejected);
      await retirement.credentialsRemoved(original.machine, now);
      const runtimeId = marker!;
      marker = randomUUID();
      expect(await attempt(replacement.machine)).toMatchObject(rejected);
      marker = runtimeId;
      const allocation = randomUUID();
      await storage.run(
        `INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,observed_state,cleanup_status,ownership_json,created_at_ms)
         SELECT ?,'infrastructure',machine_id,id,runtime_identity_id,(SELECT id FROM image_artifacts LIMIT 1),1,'absent','absent','complete','{}',?
         FROM nodes WHERE id=?`,
        [allocation, now, old!.nodeId],
      );
      await storage.run(
        `INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms)
         SELECT ?,?,pool_id,'quarantined',1000,512,0,? FROM nodes WHERE id=?`,
        [randomUUID(), allocation, now, old!.nodeId],
      );
      expect(await attempt(replacement.machine)).toMatchObject(rejected);
      await storage.run(
        "UPDATE capacity_claims SET state='released',released_at_ms=? WHERE allocation_id=?",
        [now, allocation],
      );
      expect(
        await storage.all(
          "SELECT enabled FROM provider_connections WHERE runtime_identity_id=?",
          [runtimeId],
        ),
      ).toEqual([{ enabled: 0n }]);
      register.mockRejectedValueOnce(new Error("Interrupted after binding"));
      expect(await attempt(replacement.machine)).toMatchObject({
        phase: "waiting_for_runtime",
      });
      expect(requestedIds.at(-1)).not.toBe(runtimeId);
      setup = createSetup();
      now += 8001;
      await setup.reconcile();
      expect(requestedIds.at(-1)).toBe(runtimeId);
      const ready = (await setup.read(replacement.machine)).operation;
      expect(ready).toMatchObject({
        phase: "ready",
        nodeId: expect.any(String),
      });
      expect(ready?.nodeId).not.toBe(old?.nodeId);
      expect(await attempt(replacement.machine)).toEqual(ready);
      const connections = new SQLiteProviderConnectionStore(storage);
      expect(
        await connections.listVmDeviceConnections(replacement.machine),
      ).toMatchObject([
        { enrollmentId: replacement.enrollmentId, retired: false },
      ]);
      expect(
        await connections.listVmDeviceConnections(original.machine),
      ).toEqual([]);
      expect(
        await storage.all(
          "SELECT n.id,n.machine_id,c.enabled,r.provider_endpoint_id FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id JOIN provider_connection_revisions r ON r.id=c.current_revision_id WHERE n.runtime_identity_id=? ORDER BY c.enabled",
          [runtimeId],
        ),
      ).toEqual([
        {
          id: old?.nodeId,
          machine_id: original.machine,
          enabled: 0n,
          provider_endpoint_id: original.enrollmentId,
        },
        {
          id: ready?.nodeId,
          machine_id: replacement.machine,
          enabled: 1n,
          provider_endpoint_id: replacement.enrollmentId,
        },
      ]);
      const external = await enroll();
      const externalId = randomUUID();
      const externalNamespace = randomUUID();
      vi.mocked(channels.call).mockImplementationOnce(
        async (_target, _command, _signal, options) => {
          const request = VmEngineSetupDeviceRequestSchema.parse(
            options.request,
          );
          return options.decode({
            phase: "ready",
            ownership: "attached",
            runtime: {
              managedByDevice: false,
              installationId: request.installationId,
              runtimeIdentityId: externalId,
              nativeRuntimeNamespaceId: externalNamespace,
            },
          });
        },
      );
      marker = externalId;
      expect(await attempt(external.machine)).toMatchObject({
        phase: "ready",
        ownership: "attached",
      });
      expect(
        await storage.get(
          "SELECT native_id FROM runtime_identities WHERE id=?",
          [externalId],
        ),
      ).toEqual({ native_id: externalNamespace });

      // A host can retire after binding but before Inventory publishes the node.
      const pending = await enroll();
      marker = undefined;
      namespace = randomUUID();
      register.mockRejectedValueOnce(
        new Error("Interrupted before node registration"),
      );
      expect(await attempt(pending.machine)).toMatchObject({
        phase: "waiting_for_runtime",
        nodeId: null,
      });
      await archive(pending.machine);
      await retirement.credentialsRemoved(pending.machine, now);
      expect(
        await storage.get(
          "SELECT enabled FROM provider_connections WHERE runtime_identity_id=?",
          [marker!],
        ),
      ).toEqual({ enabled: 0n });
      const resumed = await enroll();
      expect(await attempt(resumed.machine)).toMatchObject({
        phase: "ready",
        nodeId: expect.any(String),
      });
    } finally {
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.each([
  { scenario: "dedicated", restarts: 1 },
  { scenario: "maintenance briefly blocks the restart", restarts: 1 },
  {
    scenario: "competing power request cancelled before dispatch",
    restarts: 1,
  },
  { scenario: "restart dispatched but rejected", restarts: 1 },
  { scenario: "shared", restarts: 0 },
  { scenario: "switched to shared before dispatch", restarts: 0 },
  { scenario: "already rebooted before dispatch", restarts: 0 },
  { scenario: "implicit preparation", restarts: 0 },
  { scenario: "attached engine", restarts: 0 },
])(
  "handles a pending Hyper-V reboot on $scenario",
  async ({ scenario, restarts }) => {
    const directory = await mkdtemp(join(tmpdir(), "hitchlet-hyperv-restart-"));
    const storage = await openStorage(directory);
    try {
      const users = await initializeSimulatorLedger(storage);
      let now = Date.now();
      const hosts = new SQLiteHostEnrollmentStore(storage);
      const credential = "a".repeat(64);
      const { state, enrollmentId } = await hosts.connectDevice(
        randomUUID(),
        credential,
        {
          name: "Windows",
          os: "windows",
          architecture: "amd64",
          version: "fixture",
          cpu: "fixture",
          logicalCpu: 4,
          memoryMiB: 8192,
          diskMiB: 8192,
          addresses: [],
          backends: [],
          collectedAt: new Date(now).toISOString(),
        },
        "Windows",
        now,
        {
          bootId: randomUUID(),
          presence: scenario === "shared" ? "present" : "absent",
        },
      );
      if (state.type !== "state" || !enrollmentId)
        throw new Error("Enrollment failed");
      const machine = state.machineId;
      const share = () =>
        storage.run("UPDATE machines SET usage_mode='shared' WHERE id=?", [
          machine,
        ]);
      if (scenario === "shared") await share();

      const channels = new DeviceChannels();
      const channelState = vi
        .spyOn(channels, "commandState")
        .mockReturnValue("ready");
      const restart = vi.fn();
      vi.spyOn(channels, "call").mockImplementation(
        async (target, command, _signal, options) => {
          expect(target).toBe(enrollmentId);
          if (command(randomUUID()).type === "device.power") {
            restart(options.request);
            return options.decode({
              action: "restart",
              state:
                scenario === "restart dispatched but rejected"
                  ? "rejected"
                  : "accepted",
            });
          }
          return options.decode({
            phase: "restart_required",
            ownership: scenario === "attached engine" ? "attached" : "managed",
          });
        },
      );
      const setup = new VmEngineSetup(
        new SQLiteVmEngineSetupStore(storage),
        channels,
        { preparedFacts: vi.fn() },
        vi.fn(),
        () => now,
      );
      const installation = await setup.start(
        machine,
        users.adminId,
        scenario === "implicit preparation" ? undefined : "hyperv",
      );
      const energy = new SQLiteEnergyStore(storage);
      const held = scenario === "maintenance briefly blocks the restart";
      if (held) await storage.run("UPDATE system_maintenance SET paused=1");
      const competing =
        scenario === "competing power request cancelled before dispatch";
      if (competing) {
        await energy.begin(
          await energy.read(machine, now),
          "restart",
          "manual",
        );
      }
      await setup.reconcile();
      expect((await setup.read(machine)).operation).toMatchObject({
        id: installation?.id,
        phase: "restart_required",
      });
      if (scenario === "shared") {
        const inventory = await hosts.deviceInventory(machine);
        const role = { state: "enabled" as const, observedAtMs: now };
        const view = await setup.read(machine);
        expect(
          setup.installation(view, inventory?.snapshot, [], role),
        ).toMatchObject({
          option: { status: "installing" },
          discovered: null,
        });
        expect(
          setup.installation(
            { ...view, operation: null },
            inventory?.snapshot,
            [],
            role,
          ).discovered,
        ).toBe("hyperv");
        expect(await setup.start(machine, users.adminId)).toEqual(
          view.operation,
        );
      }
      const reconnect = () =>
        hosts.syncDevice(enrollmentId, ++now, undefined, {
          bootId: randomUUID(),
          presence: "absent",
        });
      if (scenario === "switched to shared before dispatch") await share();
      if (scenario === "already rebooted before dispatch") await reconnect();

      // Recover the queued restart with a fresh worker and poll the same boot again.
      const power = new DevicePower(
        energy,
        channels,
        new SmartPlugs(energy.plugs, [], undefined, () => now),
        () => now,
      );
      if (held) {
        for (let poll = 0; poll < 2; poll++) {
          await power.tick();
          expect((await energy.read(machine, now)).transition).toBeNull();
          now += 8_001;
          await setup.reconcile();
        }
        expect(restart).not.toHaveBeenCalled();
        expect(
          await storage.all(
            "SELECT id FROM operations WHERE kind='environment.power' AND machine_id=?",
            [machine],
          ),
        ).toEqual([]);
        await storage.run("UPDATE system_maintenance SET paused=0");
      }
      if (restarts && !competing && !held) {
        channelState.mockReturnValue("offline");
        await power.tick();
        expect(restart).not.toHaveBeenCalled();
        channelState.mockReturnValue("ready");
      }
      await power.tick();
      if (competing) {
        expect(restart).not.toHaveBeenCalled();
        expect((await energy.read(machine, now)).transition).toBeNull();
      }
      now += 8_001;
      await setup.reconcile();
      await power.tick();
      expect(restart).toHaveBeenCalledTimes(restarts);
      if (scenario === "restart dispatched but rejected") {
        expect((await energy.read(machine, now)).transition).toBeNull();
        expect(
          await storage.all(
            "SELECT state,attempt_count FROM operations WHERE kind='environment.power' AND machine_id=?",
            [machine],
          ),
        ).toEqual([{ state: "failed", attempt_count: 1n }]);
        return;
      }
      if (scenario === "shared") {
        expect((await power.view(machine)).protection).toBe("occupied");
        await expect(power.request(machine, "restart")).rejects.toMatchObject({
          code: "conflict",
        });
        await expect(
          power.request(machine, "restart", undefined, randomUUID()),
        ).rejects.toMatchObject({ code: "conflict" });
        const otherWork = randomUUID();
        const begin = energy.begin.bind(energy);
        vi.spyOn(energy, "begin").mockImplementationOnce(async (...args) => {
          const id = await begin(...args);
          await storage.run(
            `INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,request_hash,
              intent_json,next_check_at_ms,created_at_ms,updated_at_ms)
             SELECT ?,machine_id,machine_epoch,controller_epoch,'host_engine_deploy','deploy',?,request_hash,'{}',?,?,?
             FROM operations WHERE id=?`,
            [otherWork, otherWork, now, now, now, id],
          );
          return id;
        });
        await expect(
          power.request(machine, "restart", undefined, installation!.id),
        ).resolves.toMatchObject({ state: "rejected" });
        await expect(
          power.request(machine, "restart", undefined, installation!.id),
        ).rejects.toMatchObject({ code: "conflict" });
        await storage.run(
          "UPDATE operations SET state='succeeded' WHERE id=?",
          [otherWork],
        );
        expect(restart).not.toHaveBeenCalled();
        await expect(
          power.request(machine, "restart", undefined, installation!.id),
        ).resolves.toMatchObject({ state: "accepted" });
        expect(restart).toHaveBeenCalledExactlyOnceWith({ action: "restart" });
      }
      if (restarts) {
        expect(restart).toHaveBeenCalledWith({ action: "restart" });
        // Windows Server can stay offline for longer than a normal power cycle.
        now += 163_000;
        await power.tick();
        expect((await energy.read(machine, now)).transition).toBeTruthy();
        await reconnect();
        await power.tick();
        expect((await energy.read(machine, now)).transition).toBeNull();
        expect(
          await storage.all(
            "SELECT state, json_extract(intent_json,'$.vmEngineOperationId') AS setup FROM operations WHERE kind='environment.power' AND machine_id=? AND attempt_count>0",
            [machine],
          ),
        ).toEqual([{ state: "succeeded", setup: installation?.id }]);
      }
    } finally {
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it("resumes a VM engine setup across reboot, binds its exact Runtime, and submits the original VM request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-vm-engine-setup-"));
  const storage = await openStorage(directory);
  try {
    const users = await initializeSimulatorLedger(storage);
    const machine = randomUUID(),
      enrollment = randomUUID(),
      identity = randomUUID();
    const namespace = randomUUID();
    const firstRelease = { runtime: { digest: "a".repeat(64), bytes: 100 } };
    const nextRelease = { runtime: { digest: "b".repeat(64), bytes: 200 } };
    const replacementRelease = {
      runtime: { digest: "c".repeat(64), bytes: 300 },
    };
    let release: typeof firstRelease | undefined;
    const requestedReleases = new Set<string>();
    let now = Date.now(),
      restarting = true,
      removalNeedsRestart = true,
      releaseUnavailable = false,
      attachedEngine = false;
    await storage.run(
      "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,created_at_ms,updated_at_ms) VALUES(?,'Windows','local','dedicated','windows','amd64',?,?)",
      [machine, now, now],
    );
    await storage.run(
      "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,2000,4096,4096,?,?)",
      [machine, machine, now, now],
    );
    await storage.run(
      "INSERT INTO host_enrollments(id,host_identity,machine_id,snapshot_json,device_credential_hash) VALUES(?,?,?,?,?)",
      [enrollment, identity, machine, "{}", "a".repeat(64)],
    );
    const channels = new DeviceChannels();
    const setupIds = new Set<string>();
    vi.spyOn(channels, "call").mockImplementation(
      async (target, command, _signal, options) => {
        expect(target).toBe(enrollment);
        if (command(randomUUID()).type === "vm.engine.retire") {
          const retired = DeviceVmEngineRetireSchema.parse(options.request);
          expect(retired.removeEngine).toBe(!attachedEngine);
          return options.decode({
            type: attachedEngine
              ? "retained"
              : removalNeedsRestart
                ? "restart_required"
                : "removed",
          });
        }
        const requested = VmEngineSetupDeviceRequestSchema.parse(
          options.request,
        );
        setupIds.add(requested.operationId);
        expect(requested.provider).toBe("hyperv");
        if (!requested.assets)
          return options.decode({ phase: "ready", ownership: "managed" });
        requestedReleases.add(requested.assets.runtime.digest);
        if (releaseUnavailable)
          return options.decode({
            phase: "failed",
            issue: "artifact_unavailable",
          });
        return options.decode(
          restarting
            ? { phase: "restart_required", ownership: "managed" }
            : {
                phase: "ready",
                ownership: attachedEngine ? "attached" : "managed",
                runtime: {
                  managedByDevice: true,
                  installationId: requested.installationId,
                  runtimeIdentityId: requested.runtimeIdentityId,
                  nativeRuntimeNamespaceId: namespace,
                },
              },
        );
      },
    );
    const inventory = new InventoryNodeRegistration(
      new SQLiteMachineNodeStore(storage),
      () => true,
      () => now,
      randomUUID,
    );
    const createSetup = () =>
      new VmEngineSetup(
        new SQLiteVmEngineSetupStore(storage),
        channels,
        {
          async preparedFacts(target, platform, runtime) {
            expect(target).toBe(enrollment);
            expect(platform).toBe("hyperv");
            expect(runtime.nativeRuntimeNamespaceId).toBe(namespace);
            return {
              available: true,
              hostArchitecture: "AMD64",
              hostOS: "windows",
              hyperVVersion: "fixture",
              hostCpuCount: 4,
              hostMemoryBytes: 8_589_934_592,
              implementedOperations: [],
              nativeRuntimeNamespaceId: namespace,
            };
          },
        },
        (input) => inventory.register(input),
        () => now,
        { release: async () => release },
      );
    let setup = createSetup();
    const docker = {
      view: vi.fn(async () => ({ available: false, operation: null })),
      start: vi.fn(),
    };
    const ticketId = randomUUID();
    const acquire = vi.fn(async () => ({
      ticketId,
      phase: "queued" as const,
      replayed: false,
    }));
    const failure = vi.fn();
    const createWorkflow = () =>
      new EngineEnvironments(
        new SQLiteEngineEnvironmentStore(storage),
        docker,
        { acquire },
        failure,
        () => now,
        setup,
      );
    let workflow = createWorkflow();
    const requestId = randomUUID();
    const request = {
      kind: "vm" as const,
      guestOs: "linux" as const,
      image: { versionId: users.imageVersionId },
      networkProfileId: users.networkProfileId,
      resources: {
        cpuMillis: 500,
        memoryMiB: 512,
        scratchMiB: 0,
        isolation: "virtual_machine" as const,
      },
    };
    await workflow.submit(users.adminId, machine, requestId, request);
    await workflow.reconcile();
    await setup.reconcile();
    expect((await setup.read(machine)).operation).toMatchObject({
      phase: "waiting_for_runtime",
      issue: "artifact_unavailable",
      nodeId: null,
    });
    expect(acquire).not.toHaveBeenCalled();
    release = firstRelease;
    now += 8_001;
    await setup.reconcile();
    expect((await setup.read(machine)).operation).toMatchObject({
      phase: "restart_required",
      nodeId: null,
    });
    expect(acquire).not.toHaveBeenCalled();
    const savedOperation = (await setup.read(machine)).operation!;
    release = nextRelease;
    setup = createSetup();
    workflow = createWorkflow();
    restarting = false;
    now += 8_001;
    await setup.reconcile();
    const registered = (await setup.read(machine)).operation!;
    expect(registered).toMatchObject({
      id: savedOperation.id,
      phase: "ready",
      nodeId: expect.any(String),
      ownership: "managed",
    });
    const nodeId = registered.nodeId!;
    expect(setupIds.size).toBe(1);
    expect(requestedReleases).toEqual(new Set([firstRelease.runtime.digest]));
    expect(
      await storage.get("SELECT backend_kind,admission FROM nodes WHERE id=?", [
        nodeId,
      ]),
    ).toEqual({ backend_kind: "hyperv", admission: "enabled" });
    const inventoryView = new SQLiteMachineNodeStore(storage, () => now);
    const readNode = async () =>
      (await inventoryView.listMachineDependencies())
        .find((host) => host.machineId === machine)!
        .nodes.find((node) => node.id === nodeId)!;
    const initial = await readNode();
    expect(initial).toMatchObject({
      admission: "enabled",
      observedHealth: "unknown",
      canAdmit: false,
    });
    const management = new SQLiteManagementStore(storage, () => now);
    const setAdmission = (
      admission: "draining" | "enabled",
      expectedVersion: number,
    ) =>
      management.admission(
        "nodes",
        nodeId,
        { admission, expectedVersion, reason: "Engine maintenance" },
        users.adminId,
        randomUUID(),
      );
    const readSecret = vi.fn(async () => {
      throw Error("Device transport must not read HTTP secrets");
    });
    const connections = new SQLiteProviderConnectionStore(storage);
    const storageRoot = "F:\\Hitchlet";
    const admin = createInventoryAdmin(storage, {
      now: () => now,
      readSecret,
      hyperVFactsForRevision: (input) =>
        hyperVRuntimeFactsForRevision(
          input,
          { get: readSecret },
          {
            forRevision: async (revisionId, backend) => {
              const device = await connections.vmDeviceRevision(
                revisionId,
                backend,
              );
              expect(device?.enrollmentId).toBe(enrollment);
              return {
                exchangeJson: async (path, payload) => {
                  expect(path).toBe("/v1/hyperv/facts");
                  const { requestNonce, installationId, runtimeIdentityId } =
                    hyperVRuntimeFactsRequestSchema.parse(payload);
                  return {
                    requestNonce,
                    installationId,
                    runtimeIdentityId,
                    facts: {
                      available: true,
                      storageRoot,
                      hostOS: "windows",
                      hostArchitecture: "AMD64",
                      nativeRuntimeNamespaceId: namespace,
                      hostCpuCount: 4,
                      hostMemoryBytes: 8_589_934_592,
                      hyperVVersion: "fixture",
                      implementedOperations: [
                        "inspect",
                        "import",
                        "configure",
                        "start",
                        "stop",
                        "remove",
                      ],
                      templates: [
                        {
                          name: "ubuntu",
                          artifactDigest: "sha256:" + "c".repeat(64),
                          proofKind: "sealed_export_bundle_v1",
                          sealedAt: new Date(now).toISOString(),
                          template: {
                            configPath: "C:\\Templates\\base.vmcx",
                            configSha256: "a".repeat(64),
                            guestOs: "linux",
                            architecture: "amd64",
                            generation: 2,
                          },
                        },
                      ],
                    },
                  };
                },
              };
            },
          },
        ),
    });
    const configured = await admin.configureHyperVNodeRuntime({
      nodeId,
      expectedVersion: initial.version,
      operatorId: users.adminId,
      requestId: randomUUID(),
      config: {
        switchName: "Default Switch",
        managementDenyRevisionId: randomUUID(),
        managementDenyRules: [],
      },
    });
    const paused = await setAdmission("draining", configured.version);
    await new SQLiteVmEngineSetupStore(storage).markManaged(
      nodeId,
      enrollment,
      now,
    );
    expect(await readNode()).toMatchObject({
      admission: "draining",
      canAdmit: false,
    });
    await admin.configureEngineStorage(
      nodeId,
      { kind: "local", path: storageRoot, expectedRevisionId: null },
      users.adminId,
      randomUUID(),
    );
    const resumed = await setAdmission("enabled", paused.version);
    expect(await readNode()).toMatchObject({
      admission: "enabled",
      canAdmit: false,
    });
    const scope = {
      status: "passed" as const,
      summary: "fixture",
      evidenceRef: "fixture",
    };
    const attested = await admin.attestHyperVNodeCapabilities({
      nodeId,
      expectedVersion: resumed.version,
      operatorId: users.adminId,
      requestId: randomUUID(),
      backendKind: "hyperv",
      expectedNamespaceId: namespace,
      expectedHyperVVersion: "fixture",
      templateRef: "ubuntu",
      templateDigest: "sha256:" + "c".repeat(64),
      guestOs: "linux",
      architecture: "amd64",
      checkedAt: new Date(now).toISOString(),
      report: {
        runId: randomUUID(),
        sha256: "e".repeat(64),
        scopes: {
          resourceLimits: scope,
          sshBootstrap: scope,
          cleanupRecovery: scope,
        },
      },
      networkProfileRevisionIds: [],
      storageProfileRevisionIds: [],
    });
    expect(attested.admission).toBe("enabled");
    expect(readSecret).not.toHaveBeenCalled();
    await workflow.reconcile();
    await workflow.reconcile();
    expect(acquire).not.toHaveBeenCalled();
    await storage.run("UPDATE machines SET admission='enabled' WHERE id=?", [
      machine,
    ]);
    now += 5_001;
    await workflow.reconcile();
    await workflow.reconcile();
    expect(acquire).toHaveBeenCalledExactlyOnceWith(
      users.adminId,
      expect.any(String),
      {
        ...request,
        locality: "local_only",
        allowedMachineIds: [machine],
        allowedNodeIds: [nodeId],
        allowedProviders: ["hyperv"],
      },
      { automaticLease: true },
    );
    expect((await workflow.list(users.adminId, machine))[0]).toMatchObject({
      phase: "ticket_submitted",
      ticketId,
    });
    expect(docker.start).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();

    const backingAllocation = randomUUID(),
      guestPool = randomUUID(),
      guestNode = randomUUID();
    const guestAllocation = randomUUID(),
      vmArtifact = randomUUID();
    await storage.run(
      "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,variant,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms) SELECT ?,id,'hyperv','vm','amd64','linux','retirement-backing','qa','sha256:test',0,0,0,'{}','{}',? FROM image_versions LIMIT 1",
      [vmArtifact, now],
    );
    await storage.run(
      "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,observed_state,ownership_json,created_at_ms) SELECT ?,'infrastructure',machine_id,id,runtime_identity_id,?,1,'present','running','{}',? FROM nodes WHERE id=?",
      [backingAllocation, vmArtifact, now, nodeId],
    );
    await new SQLiteProviderConnectionStore(storage).connectDockerOverDevice(
      enrollment,
      machine,
      {
        transport: "device",
        engineId: "nested-docker",
        dockerVersion: "29.5.2",
        apiVersion: "1.52",
        minimumApiVersion: "1.44",
        os: "linux",
        architecture: "amd64",
        cpuCount: 2,
        memoryBytes: 2147483648,
        containerCount: 0,
        unmanagedContainerCount: 0,
      },
    );
    await storage.run(
      "INSERT INTO capacity_pools(id,machine_id,parent_allocation_id,total_cpu_millis,total_memory_mib,total_scratch_mib) VALUES(?,?,?,500,256,0)",
      [guestPool, machine, backingAllocation],
    );
    await storage.run(
      "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission) SELECT ?,?,'Guest Docker','docker',c.id,c.runtime_identity_id,?,'enabled' FROM provider_connections c JOIN runtime_identities r ON r.id=c.runtime_identity_id WHERE r.native_id='nested-docker'",
      [guestNode, machine, guestPool],
    );
    await storage.run(
      "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,observed_state,ownership_json,created_at_ms) SELECT ?,'infrastructure',n.machine_id,n.id,n.runtime_identity_id,(SELECT id FROM image_artifacts WHERE environment_kind='container' LIMIT 1),1,'present','running','{}',? FROM nodes n WHERE n.id=?",
      [guestAllocation, now, guestNode],
    );
    await storage.run(
      "INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms) VALUES(?,?,?,'committed',200,128,0,?)",
      [randomUUID(), guestAllocation, guestPool, now],
    );
    const retired = new EngineRetirementService(
      new SQLiteEngineRetirementStore(storage),
      { retire: vi.fn() },
      () => now,
      setup,
    );
    await storage.run(
      "UPDATE host_enrollments SET device_boot_id=?, device_last_seen_at_ms=? WHERE id=?",
      [randomUUID(), now, enrollment],
    );
    const removal = await retired.start(nodeId, users.adminId, "uninstall");
    await storage.run(
      "UPDATE allocations SET desired_state='absent',observed_state='absent',cleanup_status='complete' WHERE id IN(?,?)",
      [backingAllocation, guestAllocation],
    );
    await retired.reconcile();
    expect(await retired.read(nodeId)).toMatchObject({
      phase: "draining",
      pendingAllocations: 1,
    });
    await storage.run(
      "UPDATE capacity_claims SET state='released',released_at_ms=? WHERE allocation_id=?",
      [now, guestAllocation],
    );
    await retired.reconcile();
    expect(await retired.read(nodeId)).toMatchObject({
      phase: "waiting_for_restart",
    });
    const energy = new SQLiteEnergyStore(storage);
    const power = new DevicePower(
      energy,
      channels,
      new SmartPlugs(energy.plugs, [], undefined, () => now),
      () => now,
    );
    vi.spyOn(channels, "commandState").mockReturnValue("ready");
    const restart = vi.fn();
    vi.mocked(channels.call).mockImplementationOnce(
      async (_target, command, _signal, options) => {
        expect(command(randomUUID()).type).toBe("device.power");
        restart(options.request);
        return options.decode({ action: "restart", state: "accepted" });
      },
    );
    await power.tick();
    expect(restart).toHaveBeenCalledExactlyOnceWith({ action: "restart" });
    now += 5_001;
    await retired.reconcile();
    await power.tick();
    expect(
      await storage.all(
        "SELECT json_extract(intent_json,'$.vmEngineOperationId') AS operation FROM operations WHERE kind='environment.power' AND machine_id=?",
        [machine],
      ),
    ).toEqual([{ operation: removal.id }]);
    await storage.run(
      "UPDATE host_enrollments SET device_boot_id=?, device_last_seen_at_ms=? WHERE id=?",
      [randomUUID(), now, enrollment],
    );
    await power.tick();
    now += 5_001;
    removalNeedsRestart = false;
    await retired.reconcile();
    expect(await retired.read(nodeId)).toMatchObject({
      phase: "retired",
      disposition: "removed",
    });
    expect((await setup.read(machine)).operation).toMatchObject({
      phase: "retired",
      nodeId: null,
    });
    releaseUnavailable = true;
    await setup.start(machine, users.adminId);
    await setup.reconcile();
    expect((await setup.read(machine)).operation).toMatchObject({
      phase: "failed",
      issue: "artifact_unavailable",
    });
    releaseUnavailable = false;
    release = replacementRelease;
    attachedEngine = true;
    await setup.start(machine, users.adminId);
    await setup.reconcile();
    expect((await setup.read(machine)).operation).toMatchObject({
      phase: "ready",
      nodeId,
      ownership: "attached",
    });
    expect(await retired.read(nodeId)).toBeNull();
    expect(requestedReleases).toEqual(
      new Set([
        firstRelease.runtime.digest,
        nextRelease.runtime.digest,
        replacementRelease.runtime.digest,
      ]),
    );
    await retired.start(nodeId, users.adminId);
    await retired.reconcile();
    expect(await retired.read(nodeId)).toMatchObject({
      phase: "retired",
      disposition: "detached",
    });
  } finally {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});
