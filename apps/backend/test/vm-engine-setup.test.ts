import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  DeviceVmEngineRetireSchema,
  VmEngineSetupDeviceRequestSchema,
} from "@hitchlet/contracts/admin";
import { InventoryNodeRegistration } from "@hitchlet/inventory";
import { openStorage } from "@hitchlet/sqlite";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteEngineEnvironmentStore,
  SQLiteEngineRetirementStore,
  SQLiteMachineNodeStore,
  SQLiteVmEngineSetupStore,
} from "@hitchlet/sqlite/inventory";
import { DeviceChannels } from "../src/bootstrap/device-channels.js";
import { EngineEnvironments } from "../src/workflows/manage-infrastructure/engine-environments.js";
import { EngineRetirementService } from "../src/workflows/manage-platform/engine-retirement.js";
import { VmEngineSetup } from "../src/workflows/manage-platform/vm-engine-setup.js";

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
    ).toEqual({ backend_kind: "hyperv", admission: "disabled" });
    await workflow.reconcile();
    await workflow.reconcile();
    expect(acquire).not.toHaveBeenCalled();
    await storage.run("UPDATE machines SET admission='enabled' WHERE id=?", [
      machine,
    ]);
    await storage.run("UPDATE nodes SET admission='enabled' WHERE id=?", [
      nodeId,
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
    await retired.start(nodeId, users.adminId, "uninstall");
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
