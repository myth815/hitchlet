import { EndpointApi } from "./fixtures/netbird-endpoints.js";
import { SQLiteManagedNetworks } from "@hitchlet/sqlite/managed-networks";
import { ManagedNetworks } from "../src/workflows/manage-network/managed-networks.js";
import { NetBirdNetworkGateway } from "../src/bootstrap/network/netbird.js";
import type { TartProjectRequest } from "@hitchlet/contracts/internal";
import { fixtureMachineLogto } from "./fixtures/logto.js";
import { SQLiteRuntimeBindings } from "@hitchlet/sqlite/execution";
import { SmartPlugs } from "../src/bootstrap/smart-plugs.js";
import { testPlug } from "./fixtures/test-plug.js";
import { DevicePower } from "../src/bootstrap/device-power.js";
import { PowerSettingsSchema } from "@hitchlet/contracts/admin";
import { NODE_OBSERVATION_MAX_AGE_MS } from "@hitchlet/capacity";
import {
  loadMachineAdmission,
  SQLiteTicketStore,
} from "@hitchlet/sqlite/tickets";
import { SQLiteEnergyStore } from "@hitchlet/sqlite/maintenance";
import Database from "better-sqlite3";
import { createTicketQueries } from "../dist/bootstrap/sqlite/queries.js";
import { EnvironmentQueries } from "@hitchlet/environments";
import { SQLiteEnvironmentReadStore } from "@hitchlet/sqlite/environments";
import {
  SQLiteHostEnrollmentStore,
  SQLiteMachineNodeStore,
} from "@hitchlet/sqlite/inventory";
import { SQLiteProfileStore } from "@hitchlet/sqlite/administration";
import { SQLiteOperationStore } from "@hitchlet/sqlite/execution";
import { executionCreateJournalPolicy } from "../src/bootstrap/providers/execution-registry.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { openStorage } from "@hitchlet/sqlite";
import { createTicketService } from "../dist/bootstrap/sqlite/tickets.js";
import { createOperationWorker } from "../dist/bootstrap/sqlite/operation-worker.js";
import { PersistentSimulator } from "../dist/bootstrap/providers/simulator.js";
import { LeaseService } from "../src/bootstrap/sqlite/leases.js";
import { createLeaseAccess } from "../src/bootstrap/sqlite/access.js";
import { SQLiteLeaseAccessReadStore } from "@hitchlet/sqlite/access";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import { createHash, randomUUID } from "node:crypto";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { RuntimeNetworkHttpClient } from "@hitchlet/runtime-client";
import { DockerSshConnections } from "../src/bootstrap/providers/runtime/docker-connections.js";
import { SQLiteManagementStore } from "@hitchlet/sqlite/administration";
import { createEd25519Fixture } from "./fixtures/ed25519.js";
import { openStorageForWriteLockTest } from "./fixtures/sqlite-write-lock.js";
import type {
  TartAllocationIdentity,
  TartGuestBootstrapReceipt,
  TartGuestBootstrapRequest,
  TartInspection,
  TartNetworkCleanupReceipt,
  TartNetworkPlan,
  TartReconcileRequest,
} from "@hitchlet/contracts/internal";
import { createTartExecutionComposition } from "../src/bootstrap/sqlite/tart-runtime-composition.js";
import { resolveTartCleanupRuntime } from "../src/bootstrap/providers/tart/tart-runtime-resolver.js";
import type { RuntimeAgentJsonTransport } from "@hitchlet/runtime-client";
import { createTicketService as createSourceTicketService } from "../src/bootstrap/sqlite/tickets.js";
import { createManagementService } from "../src/bootstrap/sqlite/management.js";

function tartNetworkObservation(
  identity: TartAllocationIdentity,
  network: TartNetworkPlan,
  vmName: string,
  at: number,
) {
  if (network.mode === "trusted_nat")
    return {
      backend: "nat" as const,
      status: "not_enforced" as const,
      identity,
      revisionId: network.revisionId,
      contractHash: network.contractHash,
      vm: {
        vmName,
        device: "41",
        inode: "2048",
        macAddress: "02:00:00:00:00:41",
      },
      observedAt: new Date(at).toISOString(),
    };
  const readback = {
    allow: ["in proto tcp 192.0.2.0/24 port 22"],
    block: ["out 0.0.0.0/0"],
    ruleCount: 2,
  };
  return {
    backend: "softnet" as const,
    status: "policy_match" as const,
    identity,
    revisionId: network.revisionId,
    contractHash: network.contractHash,
    policyHash: `sha256:${createHash("sha256")
      .update(
        JSON.stringify({
          allow: [...readback.allow].sort(),
          block: [...readback.block].sort(),
        }),
      )
      .digest("hex")}`,
    vm: {
      vmName,
      device: "41",
      inode: "2048",
      macAddress: "02:00:00:00:00:41",
    },
    process: { pid: 321, startedAt: new Date(at - 1000).toISOString() },
    control: { transport: "unix_stream_fd" as const, connected: true as const },
    readback,
    observedAt: new Date(at).toISOString(),
  };
}

function tartNetworkCleanupReceipt(
  identity: TartAllocationIdentity,
  network: TartNetworkPlan,
  vmName: string,
  at: number,
): TartNetworkCleanupReceipt {
  return {
    backend: "softnet",
    status: "removed",
    identity,
    revisionId: network.revisionId,
    contractHash: network.contractHash,
    policyHash: `sha256:${"c".repeat(64)}`,
    vm: {
      vmName,
      device: "41",
      inode: "2048",
      macAddress: "02:00:00:00:00:41",
    },
    process: { pid: 321, startedAt: new Date(at - 1000).toISOString() },
    processExitObserved: true,
    readback: {
      allow: [],
      block: ["in 0.0.0.0/0", "out 0.0.0.0/0"],
      ruleCount: 2,
    },
    observedAt: new Date(at).toISOString(),
  };
}

const dirs: string[] = [];
const opened: Awaited<ReturnType<typeof openStorage>>[] = [];
async function fixture(
  tartMode?: "isolated",
  now: number = Date.now(),
  open = openStorage,
) {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-tickets-"));
  dirs.push(dir);
  const storage = await open(dir);
  opened.push(storage);
  const auth = JSON.stringify({
    imageIds: "all",
    nodeIds: ["40000000-0000-4000-8000-000000000001"],
    networkProfileIds: ["30000000-0000-4000-8000-000000000001"],
    storageProfileIds: "all",
  });
  const quota = JSON.stringify({
    maxQueuedTickets: 10,
    maxActiveTickets: 2,
    maxLeaseTtlSeconds: 1800,
    maxLifetimeSeconds: 86400,
    maxResources: { cpuMillis: 8000, memoryMiB: 16000, scratchMiB: 100000 },
  });
  await storage.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO consumers(id,name,kind,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES('10000000-0000-4000-8000-000000000001','one','agent',?,?,?,?)",
      params: [auth, quota, now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO consumers(id,name,kind,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES('10000000-0000-4000-8000-000000000002','two','agent',?,?,?,?)",
      params: [auth, quota, now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO images(id,name,created_at_ms) VALUES('20000000-0000-4000-8000-000000000001','image',?)",
      params: [now],
    },
    {
      kind: "run",
      sql: "INSERT INTO image_versions(id,image_id,version,status,manifest_json,created_at_ms,published_at_ms) VALUES('20000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000001','1','published','{}',?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO image_versions(id,image_id,version,status,manifest_json,created_at_ms,published_at_ms) VALUES('20000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000001','2','published','{}',?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO image_aliases(image_id,alias,image_version_id) VALUES('20000000-0000-4000-8000-000000000001','stable','20000000-0000-4000-8000-000000000002')",
    },
    {
      kind: "run",
      sql: "INSERT INTO network_profiles(id,name,created_at_ms) VALUES('30000000-0000-4000-8000-000000000001','network',?)",
      params: [now],
    },
    {
      kind: "run",
      sql: "INSERT INTO network_profile_revisions(id,profile_id,revision,policy_json,created_at_ms) VALUES('30000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000001',1,?,?)",
      params: [
        JSON.stringify({
          allowedEgress: [],
          allowedIngressSourceCidrs: [],
          ipv6: "disabled",
          ...(tartMode ? { tartMode } : {}),
        }),
        now,
      ],
    },
    {
      kind: "run",
      sql: "UPDATE network_profiles SET current_revision_id='30000000-0000-4000-8000-000000000002' WHERE id='30000000-0000-4000-8000-000000000001'",
    },
    {
      kind: "run",
      sql: "INSERT INTO storage_profiles(id,name,created_at_ms) VALUES('b0000000-0000-4000-8000-000000000001','storage',?)",
      params: [now],
    },
    {
      kind: "run",
      sql: "INSERT INTO storage_profile_revisions(id,profile_id,revision,kind,config_json,created_at_ms) VALUES('b0000000-0000-4000-8000-000000000002','b0000000-0000-4000-8000-000000000001',1,'nfs',?,?)",
      params: [
        JSON.stringify({
          sourceRef: "nas://projects",
          allowedModes: ["read_write"],
          allowedSubpaths: ["project-a"],
        }),
        now,
      ],
    },
    {
      kind: "run",
      sql: "UPDATE storage_profiles SET current_revision_id='b0000000-0000-4000-8000-000000000002' WHERE id='b0000000-0000-4000-8000-000000000001'",
    },
    {
      kind: "run",
      sql: "INSERT INTO platform_network_deny_revisions(id,revision,management_deny_rules_json,reason,created_by_consumer_id,created_at_ms) VALUES('70000000-0000-4000-8000-000000000001',1,'[]','fixture','10000000-0000-4000-8000-000000000001',?)",
      params: [now],
    },
    {
      kind: "run",
      sql: "INSERT INTO policies(id,name,kind,config_json,created_at_ms,updated_at_ms) VALUES('70000000-0000-4000-8000-000000000002','destroy','lifecycle','{}',?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES('80000000-0000-4000-8000-000000000001','docker','docker_engine','engine-1',?)",
      params: [now],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES('80000000-0000-4000-8000-000000000002','docker','80000000-0000-4000-8000-000000000001',?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES('80000000-0000-4000-8000-000000000003','80000000-0000-4000-8000-000000000002',1,'fixture','1','80000000-0000-4000-8000-000000000001',?,'{}',?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "UPDATE provider_connections SET current_revision_id='80000000-0000-4000-8000-000000000003' WHERE id='80000000-0000-4000-8000-000000000002'",
    },
    {
      kind: "run",
      sql: "INSERT INTO machines(id,name,usage_mode,host_os,architecture,admission,observed_power,labels_json,created_at_ms,updated_at_ms) VALUES('50000000-0000-4000-8000-000000000001','machine','dedicated','linux','amd64','enabled','on','{}',?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,created_at_ms,updated_at_ms) VALUES('90000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001',4000,8192,10000,1000,1024,1000,?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,observed_at_ms,created_at_ms,updated_at_ms) VALUES('40000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','node','docker','80000000-0000-4000-8000-000000000002','80000000-0000-4000-8000-000000000001','90000000-0000-4000-8000-000000000001','enabled','healthy',?, ?,?,?)",
      params: [
        JSON.stringify({
          observedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 600_000).toISOString(),
          providerVersion: "fixture",
          admissionMode: "constant_online_manual_inventory",
          resourceKinds: ["container"],
          guestOs: ["linux"],
          architectures: ["amd64"],
          cpuHardLimit: "verified",
          memoryHardLimit: "verified",
          scratchHardLimit: "unverified",
          offlineLeaseEnforcement: "unsupported",
          networkPolicyEnforcement: "verified",
          supportedAccess: ["ssh"],
          verifiedNetworkProfileRevisionIds: [
            "30000000-0000-4000-8000-000000000002",
          ],
          verifiedStorageProfileRevisionIds: [],
          accelerators: [],
          reportId: "70000000-0000-4000-8000-000000000003",
        }),
        now,
        now,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms) VALUES('a0000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','docker','container','amd64','linux','alpine@sha256:x','sha256:abc',1,1,0,'{\"accessProtocols\":[\"ssh\",\"rdp\"]}',?)",
      params: [now],
    },
    {
      kind: "run",
      sql: "UPDATE nodes SET config_json=json_object('executionMode','simulator') WHERE id='40000000-0000-4000-8000-000000000001'",
    },
  ]);
  const serviceOptions = {
    storage,
    now: () => now,
    id: (() => {
      let i = 0;
      return () => `60000000-0000-4000-8000-${String(++i).padStart(12, "0")}`;
    })(),
  };
  return {
    dir,
    now,
    storage,
    service: createTicketService(serviceOptions),
    sourceService: createSourceTicketService(serviceOptions),
  };
}

async function prepareProvisionBinding(
  storage: Awaited<ReturnType<typeof openStorage>>,
  allocationId: string | undefined,
  contractId: string,
  now: number,
  contractHash: string,
) {
  if (!allocationId) throw new Error("Ticket has no reservation");
  const installation = await storage.get<{
    installation_id: string;
    controller_epoch: number | bigint;
  }>(
    "SELECT installation_id,controller_epoch FROM installations WHERE singleton=1",
  );
  const store = new SQLiteOperationStore(storage, executionCreateJournalPolicy);
  const original = await store.createOperation(allocationId);
  if (!original) throw new Error("Provision operation is missing");
  const ownerToken = "binding-fixture";
  const claim = await store.claimOperation({
    operationId: original.id,
    token: ownerToken,
    installationId: installation?.installation_id ?? "binding-fixture",
    epoch: Number(installation?.controller_epoch ?? 1),
    now,
  });
  const inputs = await store.provisionInputs(allocationId);
  if (!claim || !inputs)
    throw new Error("Provision claim or facts are missing");
  const network = inputs.acceptance.network as Record<string, unknown>;
  const binding: Parameters<SQLiteOperationStore["bindResolvedContract"]>[0] = {
    allocationId,
    contractId,
    contractHash,
    controlVersion: claim.controlVersion,
    denyRevisionId: String(network.platformDenyRevisionId),
    generation: claim.generation,
    networkBinding: network,
    networkRevisionId: String(network.networkProfileRevisionId),
    nodeVersion: inputs.nodeVersion,
    now,
    operationId: claim.id,
    operationVersion: claim.version,
    ownerToken,
    selectionHash: String(inputs.acceptance.selectionHash),
    storageBindings: [],
    subjectVersion: inputs.subjectVersion,
  };
  return { store, binding };
}

async function configureFixtureEngineStorage(
  storage: Awaited<ReturnType<typeof openStorage>>,
  runtimeId: string,
  path: string,
) {
  await storage.run(
    "UPDATE runtime_identities SET engine_storage_json=? WHERE id=?",
    [
      JSON.stringify({ kind: "local", path, revisionId: randomUUID() }),
      runtimeId,
    ],
  );
}

async function addChildNode(
  storage: Awaited<ReturnType<typeof openStorage>>,
  now: number,
  parentObservedState: "running" | "stopped" = "running",
) {
  const capabilities =
    (
      await storage.get<{ capabilities_json: string }>(
        "SELECT capabilities_json FROM nodes WHERE id='40000000-0000-4000-8000-000000000001'",
      )
    )?.capabilities_json ?? "{}";
  await storage.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES('80000000-0000-4000-8000-000000000004','docker','docker_engine','engine-child',?)",
      params: [now],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES('80000000-0000-4000-8000-000000000005','docker','80000000-0000-4000-8000-000000000004',?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES('80000000-0000-4000-8000-000000000006','80000000-0000-4000-8000-000000000005',1,'fixture','2','80000000-0000-4000-8000-000000000004',?,'{}',?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "UPDATE provider_connections SET current_revision_id='80000000-0000-4000-8000-000000000006' WHERE id='80000000-0000-4000-8000-000000000005'",
    },
    {
      kind: "run",
      sql: "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms) VALUES('a0000000-0000-4000-8000-000000000007','20000000-0000-4000-8000-000000000002','hyperv','vm','amd64','linux','fixture-vm','sha256:vm',1,1,0,'{\"accessProtocols\":[\"ssh\",\"rdp\"]}',?)",
      params: [now],
    },
    {
      kind: "run",
      sql: "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,control_version,desired_state,observed_state,cleanup_status,resource_contract_json,ownership_json,created_at_ms,updated_at_ms) VALUES('a0000000-0000-4000-8000-000000000004','infrastructure','50000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','80000000-0000-4000-8000-000000000001','a0000000-0000-4000-8000-000000000007',1,1,'present',?,'pending','{}','{}',?,?)",
      params: [parentObservedState, now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO capacity_claims(id,allocation_id,pool_id,component,state,cpu_millis,memory_mib,scratch_mib,created_at_ms,updated_at_ms) VALUES('a0000000-0000-4000-8000-000000000005','a0000000-0000-4000-8000-000000000004','90000000-0000-4000-8000-000000000001','combined','committed',3000,4096,6000,?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO capacity_pools(id,machine_id,parent_allocation_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,created_at_ms,updated_at_ms) VALUES('90000000-0000-4000-8000-000000000002','50000000-0000-4000-8000-000000000001','a0000000-0000-4000-8000-000000000004',2500,4096,5000,500,512,500,?,?)",
      params: [now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,observed_at_ms,created_at_ms,updated_at_ms) VALUES('40000000-0000-4000-8000-000000000002','50000000-0000-4000-8000-000000000001','child','docker','80000000-0000-4000-8000-000000000005','80000000-0000-4000-8000-000000000004','90000000-0000-4000-8000-000000000002','enabled','healthy',?,?,?,?)",
      params: [capabilities, now, now, now],
    },
    {
      kind: "run",
      sql: "UPDATE consumers SET authorization_json=json_set(authorization_json,'$.nodeIds',json_array('40000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000002')) WHERE id='10000000-0000-4000-8000-000000000001'",
    },
  ]);
  await configureFixtureEngineStorage(
    storage,
    "80000000-0000-4000-8000-000000000004",
    "/var/lib/docker",
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    opened.splice(0).map((db) => db.close().catch(() => undefined)),
  );
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
const request = (seconds = 900) => ({
  image: { imageId: "20000000-0000-4000-8000-000000000001", alias: "stable" },
  resources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
  networkProfileId: "30000000-0000-4000-8000-000000000001",
  lease: { requestedSeconds: seconds },
});
const heavierRequest = (cpuMillis: number) => ({
  image: { imageId: "20000000-0000-4000-8000-000000000001", alias: "stable" },
  resources: { cpuMillis, memoryMiB: 1024, scratchMiB: 0 },
  networkProfileId: "30000000-0000-4000-8000-000000000001",
});

it("fences new acquisition and pins the storage revision through fulfillment and return", async () => {
  const { service, storage, dir, now } = await fixture();
  const consumer = "10000000-0000-4000-8000-000000000001";
  const node = "40000000-0000-4000-8000-000000000001";
  const machine = "50000000-0000-4000-8000-000000000001";
  const provider = "80000000-0000-4000-8000-000000000001";
  const installationId = "11000000-0000-4000-8000-000000000001";
  await storage.run(
    "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
    [installationId, now],
  );
  await storage.run(
    "UPDATE consumers SET kind='service',role='admin' WHERE id=?",
    [consumer],
  );
  const { logtoFile, token } = await fixtureMachineLogto(dir, consumer);
  await storage.run("UPDATE nodes SET config_json=? WHERE id=?", [
    JSON.stringify({
      executionMode: "docker",
      runtimeProfile: {
        accessHost: "fixture.invalid",
        networkCidrBase: "172.30.0.0/16",
        userlandProxy: false,
        runtimeAgent: {
          id: randomUUID(),
          baseUrl: "https://fixture.invalid",
          tokenSecretRef: "secret:" + "1".repeat(32),
          caSecretRef: "secret:" + "2".repeat(32),
          clientCertSecretRef: "secret:" + "3".repeat(32),
          clientKeySecretRef: "secret:" + "4".repeat(32),
        },
        managementDenyRevisionId: "70000000-0000-4000-8000-000000000001",
        managementDenyRules: [],
      },
    }),
    node,
  ]);
  await storage.run(
    "UPDATE image_artifacts SET requirements_json=?,access_recipe_json=?",
    [
      JSON.stringify({
        bootstrap: {
          mechanism: "hitchlet-node-ssh-v1",
          contractVersion: "1",
          identityReset: true,
        },
      }),
      JSON.stringify({
        accessProtocols: ["ssh"],
        ports: [22],
        account: "workspace",
        discovery: "docker-published-port",
        readiness: "ssh-public-key-authenticated-fingerprint",
      }),
    ],
  );

  const topology = new SQLiteMachineNodeStore(storage, () => now);
  const management = new SQLiteManagementStore(storage, () => now);
  const machineView = async () =>
    (await topology.listMachineDependencies()).find(
      (item) => item.machineId === machine,
    )!;
  expect(await machineView()).toMatchObject({
    storageAdmissionBlocker: "engine_storage_unconfigured",
    nodes: [
      {
        canAdmit: false,
        disabledReasons: expect.arrayContaining([
          "engine_storage_unconfigured",
        ]),
      },
    ],
  });
  await expect(
    service.acquire(consumer, "missing-engine-storage", request()),
  ).rejects.toMatchObject({ code: "invalid_request" });
  const before = await machineView();
  const changeAdmission = (
    admission: "enabled" | "disabled",
    expectedVersion: number,
  ) =>
    management.admission(
      "machines",
      machine,
      { admission, expectedVersion, reason: "test" },
      consumer,
      randomUUID(),
    );
  const off = await changeAdmission("disabled", before.version);
  await expect(changeAdmission("enabled", off.version)).rejects.toMatchObject({
    code: "STORAGE_CAS_FAILED",
  });

  vi.spyOn(Date, "now").mockReturnValue(now);
  const root = "/var/lib/docker";
  const externalRoot = "/mnt/engine-nas";
  const externalBackingId = "a".repeat(64);
  const workspaceProbe = vi
    .spyOn(RuntimeNetworkHttpClient.prototype, "engineWorkspace")
    .mockImplementation(async (input) => {
      if (input.action !== "probe" || input.location.path !== externalRoot)
        throw new Error("Runtime workspace path is not available");
      expect(input.nativeEngineId).toBe("engine-1");
      const { location, ...scope } = input;
      return {
        ...scope,
        location: { ...location, backingId: externalBackingId },
        availableMiB: 4096,
      };
    });
  const probe = vi
    .spyOn(DockerSshConnections.prototype, "probe")
    .mockImplementation(async () => ({
      engineId: "engine-1",
      dockerVersion: "29.1.3",
      apiVersion: "1.52",
      minimumApiVersion: "1.44",
      os: "linux",
      architecture: "amd64",
      cpuCount: 4,
      memoryBytes: 8 * 1024 ** 3,
      containerCount: 0,
      unmanagedContainerCount: 0,
      transport: "ssh",
      storageRoot: root,
    }));
  const keyFile = join(dir, "fixture-master-key");
  await writeFile(keyFile, Buffer.alloc(32, 2));
  const secrets = await LocalSecretStore.open(dir, keyFile);
  const app = await buildApp(
    loadConfig({
      DATA_DIR: dir,
      HITCHLET_LOGTO_FILE: logtoFile,
      EXECUTION_MODE: "docker",
      HITCHLET_SECRET_KEY_FILE: keyFile,
    }),
    { storage, secrets },
  );
  try {
    const configure = (
      kind: "nas" | "local",
      path: string,
      expectedRevisionId: string | null,
    ) =>
      app.inject({
        method: "PUT",
        url: `/v1/nodes/${node}/engine-storage`,
        headers: {
          authorization: `Bearer ${token}`,
          "idempotency-key": randomUUID(),
        },
        payload: { kind, path, expectedRevisionId },
      });
    const ticketWrite = (method: "POST" | "PATCH", key: string, id?: string) =>
      app.inject({
        method,
        url: id ? `/v1/tickets/${id}` : "/v1/tickets",
        headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
        payload: id ? { desiredState: "closed" } : request(),
      });
    const unavailable = await configure("nas", "/unmounted", null);
    expect(unavailable.statusCode).toBe(422);
    const saved = await configure("local", root, null);
    expect(saved.statusCode, saved.body).toBe(200);
    const original = saved.json();
    expect(await machineView()).toMatchObject({
      storageAdmissionBlocker: null,
    });
    await changeAdmission("enabled", off.version);
    const firstReceipt = await ticketWrite("POST", "first-engine-storage");
    expect(firstReceipt.statusCode, firstReceipt.body).toBe(202);
    const first = { ticketId: firstReceipt.json().ticket.id as string };
    expect(
      await storage.get("SELECT count(*) AS allocations FROM allocations"),
    ).toEqual({ allocations: 0n });

    const commit = SQLiteTicketStore.prototype.admit;
    const raced = vi
      .spyOn(SQLiteTicketStore.prototype, "admit")
      .mockImplementationOnce(async function (
        this: SQLiteTicketStore,
        command,
      ) {
        expect(command.frozenSelection.engineStorage).toEqual({
          [node]: original,
        });
        const priorChecks = probe.mock.calls.length;
        const selected = await configure(
          "nas",
          externalRoot,
          original.revisionId,
        );
        expect(selected.statusCode, selected.body).toBe(200);
        expect(probe.mock.calls).toHaveLength(priorChecks);
        return commit.call(this, command);
      });
    const stale = await ticketWrite("POST", "raced-engine-storage");
    expect(stale.statusCode, stale.body).toBe(412);
    expect(raced).toHaveBeenCalledOnce();
    raced.mockRestore();
    expect(
      await storage.get("SELECT count(*) AS tickets FROM tickets"),
    ).toEqual({ tickets: 1n });
    const configured = await storage.get<{ configuration: string }>(
      "SELECT engine_storage_json AS configuration FROM runtime_identities WHERE id=?",
      [provider],
    );
    const current = JSON.parse(configured!.configuration);
    expect(current.revisionId).not.toBe(original.revisionId);
    expect(current).toMatchObject({
      kind: "nas",
      path: externalRoot,
      backingId: externalBackingId,
    });
    expect(workspaceProbe).toHaveBeenCalled();
    expect((await configure("nas", externalRoot, null)).statusCode).toBe(409);
    expect(
      (await configure("nas", externalRoot, current.revisionId)).json(),
    ).toEqual(current);
    expect(
      await storage.get(
        "SELECT json_extract(engine_storage_json,'$.revisionId') AS revision FROM runtime_identities WHERE id=?",
        [provider],
      ),
    ).toEqual({ revision: current.revisionId });
    const second = await service.acquire(
      consumer,
      "second-engine-storage",
      request(),
    );
    const frozenStorage = (ticket: string) =>
      storage.get(
        "SELECT json_extract(accepted_contract_json,'$.engineStorage.'||?||'.revisionId') AS revision FROM tickets WHERE id=?",
        [node, ticket],
      );
    expect(await frozenStorage(first.ticketId)).toEqual({
      revision: original.revisionId,
    });
    expect(await frozenStorage(second.ticketId)).toEqual({
      revision: current.revisionId,
    });
    expect(probe).toHaveBeenCalled();

    // The simulator substitutes for native effects only. Scheduling, frozen
    // planning, lease ownership and release use the production application code.
    await storage.run(
      "UPDATE nodes SET config_json=json_object('executionMode','simulator') WHERE id=?",
      [node],
    );
    await service.cancel(second.ticketId, consumer);
    const allocation = await service.reserveNext();
    expect(allocation?.ticketId).toBe(first.ticketId);
    const execution = new PersistentSimulator(
      join(dir, "engine-storage-external"),
    );
    const create = vi.spyOn(execution, "create");
    const destroy = vi.spyOn(execution, "destroy");
    const worker = createOperationWorker({
      storage,
      execution,
      installationId,
      now: () => now,
    });
    const run = async (kind: string) => {
      const op = await storage.get<{ id: string }>(
        "SELECT id FROM operations WHERE allocation_id=? AND kind=?",
        [allocation!.allocationId, kind],
      );
      expect(op).toBeDefined();
      await worker.run(op!.id);
    };
    await run("allocation.provision");
    expect(create.mock.calls[0]?.[0].engineStorage).toEqual(original);
    expect(await service.queries.get(consumer, first.ticketId)).toMatchObject({
      phase: "ready",
    });
    const returned = await ticketWrite(
      "PATCH",
      "return-original-engine-storage",
      first.ticketId,
    );
    expect(returned.statusCode, returned.body).toBe(202);
    await run("allocation.cleanup");
    expect(destroy).toHaveBeenCalled();
    expect(await service.queries.get(consumer, first.ticketId)).toMatchObject({
      phase: "released",
      cleanupStatus: "complete",
    });
  } finally {
    await app.close();
  }
});

it("keeps a mixed device open if one engine is configured and prefers a verified warm image", async () => {
  const { service, storage, now } = await fixture();
  await addChildNode(storage, now);
  const root = "40000000-0000-4000-8000-000000000001";
  const child = "40000000-0000-4000-8000-000000000002";
  const owner = "10000000-0000-4000-8000-000000000001";
  await storage.run("UPDATE nodes SET config_json='{}' WHERE id=?", [root]);
  const topology = await new SQLiteMachineNodeStore(
    storage,
    () => now,
  ).listMachineDependencies();
  expect(topology[0]).toMatchObject({ storageAdmissionBlocker: null });
  expect(
    topology[0]?.nodes.find((node) => node.id === root)?.disabledReasons,
  ).toContain("engine_storage_unconfigured");

  await configureFixtureEngineStorage(
    storage,
    "80000000-0000-4000-8000-000000000001",
    "/var/lib/docker",
  );
  await storage.run(
    "UPDATE capacity_pools SET total_cpu_millis=8000 WHERE parent_allocation_id IS NULL",
  );
  await storage.run(
    "INSERT INTO image_caches(node_id,image_artifact_id,desired_state,observed_state,digest_verified_at_ms) VALUES(?,?,'present','ready',?)",
    [child, "a0000000-0000-4000-8000-000000000001", now],
  );
  const ticket = await service.acquire(owner, "warm-engine-storage", request());
  expect(await service.reserveNext()).toMatchObject({
    ticketId: ticket.ticketId,
    nodeId: child,
  });
});

describe("consumer environment applications", () => {
  const consumerId = "10000000-0000-4000-8000-000000000001";
  const engineId = "40000000-0000-4000-8000-000000000001";
  const linux = { environment: { mode: "requirements", os: "linux" } } as const;

  it("accepts Linux with no resource or profile fields and freezes ordinary placement", async () => {
    const { service, storage } = await fixture();
    expect(await service.preview(consumerId, linux)).toMatchObject({
      availability: "available",
      eligibleNodeIds: [engineId],
    });
    const first = await service.acquire(
      consumerId,
      "consumer-environment",
      linux,
      {
        automaticLease: true,
      },
    );
    expect(
      (
        await service.acquire(consumerId, "consumer-environment", linux, {
          automaticLease: true,
        })
      ).ticketId,
    ).toBe(first.ticketId);
    const stored = await storage.get<{ request_json: string }>(
      "SELECT request_json FROM tickets WHERE id=?",
      [first.ticketId],
    );
    expect(JSON.parse(stored!.request_json)).toMatchObject({
      image: { versionId: "20000000-0000-4000-8000-000000000002" },
      guestOs: "linux",
      networkProfileId: "30000000-0000-4000-8000-000000000001",
      lease: { requestedSeconds: 1800 },
    });
    expect(await service.reserveNext()).toMatchObject({
      ticketId: first.ticketId,
    });
  });

  it("applies the same resource and tag matching to a consumer-selected Engine", async () => {
    const { service, storage } = await fixture();
    const request = {
      ...linux,
      placement: { engineId },
      capabilityQuery: {
        op: "all",
        queries: [
          { op: "tag", tag: "cpuHardLimit" },
          { op: "tag", tag: "GPU" },
        ],
      },
      resources: { cpuMillis: { minimum: 250, maximum: 1000 } },
    };
    expect(await service.preview(consumerId, request)).toMatchObject({
      availability: "temporarily_unavailable",
      reasons: expect.arrayContaining(["capability_tags_unavailable"]),
    });
    const pending = await service.acquire(
      consumerId,
      "capability-environment",
      request,
    );
    expect(await service.reserveNext()).toBeNull();
    await storage.run(
      `UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$."GPU.H200"','verified'),version=version+1 WHERE id=?`,
      [engineId],
    );
    expect(await service.reserveNext()).toMatchObject({
      ticketId: pending.ticketId,
    });
    const reserved = await storage.get<{ requested_cpu_millis: bigint }>(
      "SELECT requested_cpu_millis FROM tickets WHERE id=?",
      [pending.ticketId],
    );
    expect(reserved?.requested_cpu_millis).toBe(250n);
  });
});

describe("independent admission review", () => {
  const consumerId = "10000000-0000-4000-8000-000000000001";
  it("accepts a zero scratch quota without admitting a positive scratch request", async () => {
    const { service, storage } = await fixture();
    await storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxResources.scratchMiB',0) WHERE id=?",
      [consumerId],
    );
    expect(await service.preview(consumerId, request())).toMatchObject({
      availability: "available",
    });
    const accepted = await service.acquire(consumerId, "no-scratch", request());
    expect(accepted.phase).toBe("queued");
    expect(await service.reserveNext()).toMatchObject({
      ticketId: accepted.ticketId,
    });
    await expect(
      service.acquire(consumerId, "positive-scratch", {
        ...request(),
        resources: { ...request().resources, scratchMiB: 1 },
      }),
    ).rejects.toThrow("scratchMiB exceeds the authorized maximum");
    expect(await storage.get("SELECT count(*) n FROM tickets")).toMatchObject({
      n: 1n,
    });
  });
  it("keeps authorized requests queued while a machine temporarily drains", async () => {
    const { service, storage } = await fixture();
    await storage.run(
      "UPDATE machines SET admission='draining',version=version+1",
    );
    const ticket = await service.acquire(consumerId, "review-drain", request());
    expect(ticket.phase).toBe("queued");
    expect(await service.reserveNext()).toBeNull();
  });
  it("does not reserve a node without verified CPU, memory, and network enforcement", async () => {
    for (const [capability, key] of [
      ["cpuHardLimit", "cpu"],
      ["memoryHardLimit", "memory"],
      ["networkPolicyEnforcement", "network"],
    ] as const) {
      const { service, storage } = await fixture();
      await storage.run(
        `UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.${capability}','unverified'),version=version+1`,
      );
      await service.acquire(consumerId, `review-${key}`, request());
      expect(await service.reserveNext()).toBeNull();
    }
  });
  it("does not silently downgrade required scratch enforcement", async () => {
    const { service } = await fixture();
    const base = request();
    await service.acquire(consumerId, "review-scratch", {
      ...base,
      resources: {
        ...base.resources,
        scratchMiB: 1024,
        scratchEnforcement: "required",
      },
    });
    expect(await service.reserveNext()).toBeNull();
  });
  it("does not allocate a CPU-only node for an accelerator request", async () => {
    const { service, storage } = await fixture();
    const base = request();
    await expect(
      service.acquire(consumerId, "review-accelerator", {
        ...base,
        resources: {
          ...base.resources,
          accelerators: [{ api: "cuda", requiredFeatures: [] }],
        },
      }),
    ).rejects.toMatchObject({ code: "environment_unsupported" });
    expect(await service.reserveNext()).toBeNull();
    expect(await storage.get("SELECT count(*) AS n FROM tickets")).toEqual({
      n: 0n,
    });
    expect(await storage.get("SELECT count(*) AS n FROM allocations")).toEqual({
      n: 0n,
    });
    expect(
      await storage.get("SELECT count(*) AS n FROM capacity_claims"),
    ).toEqual({ n: 0n });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM operations WHERE kind='allocation.provision'",
      ),
    ).toEqual({ n: 0n });
  });
  it("rejects invalid capability expiry instead of treating NaN as fresh", async () => {
    const { service, storage } = await fixture();
    await storage.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.expiresAt','invalid-date'),version=version+1",
    );
    await service.acquire(consumerId, "review-expiry", request());
    expect(await service.reserveNext()).toBeNull();
  });
  it("keeps local-only tickets off cloud machines at admission and reservation", async () => {
    const beforeAcquire = await fixture();
    await beforeAcquire.storage.run(
      "UPDATE machines SET source='cloud',version=version+1",
    );
    await expect(
      beforeAcquire.service.acquire(consumerId, "cloud-directory", request()),
    ).rejects.toThrow("No authorized node can run this image version");

    const beforeReserve = await fixture();
    await beforeReserve.service.acquire(consumerId, "cloud-reserve", request());
    await beforeReserve.storage.run(
      "UPDATE machines SET source='cloud',version=version+1",
    );
    expect(await beforeReserve.service.reserveNext()).toBeNull();
  });
  it("requires both verified node and artifact access protocol support", async () => {
    for (const [sql, label] of [
      [
        "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.supportedAccess',json_array('rdp')),version=version+1",
        "node-access",
      ],
      [
        "UPDATE image_artifacts SET access_recipe_json=json_set(access_recipe_json,'$.accessProtocols',json_array('rdp'))",
        "artifact-access",
      ],
    ] as const) {
      const { service, storage } = await fixture();
      await storage.run(sql);
      await expect(
        service.acquire(consumerId, label, request()),
      ).rejects.toMatchObject({ code: "environment_unsupported" });
      expect(await service.reserveNext()).toBeNull();
    }
  });
});

describe("queued ticket fairness", () => {
  it("blocks a queued request for a disabled backend before capacity reservation", async () => {
    const unsupported = await fixture();
    const closed = createSourceTicketService({
      storage: unsupported.storage,
      now: () => unsupported.now,
      enabledExecutionMode: "docker",
    });
    await closed.acquire(
      "10000000-0000-4000-8000-000000000001",
      "unsupported-backend",
      request(),
    );
    expect(await closed.reserveNext()).toBeNull();
    const preview = await createManagementService(
      unsupported.storage,
      createTicketService({
        storage: unsupported.storage,
        now: () => unsupported.now,
        enabledExecutionMode: "docker",
      }),
      () => unsupported.now,
    ).feasibility("10000000-0000-4000-8000-000000000001", request());
    expect(preview.reasons).toContain("execution_mode_disabled");
    expect(
      Number(
        (await unsupported.storage.get<{ n: bigint }>(
          "SELECT count(*) n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(0);

    const simulator = await fixture();
    const enabled = createSourceTicketService({
      storage: simulator.storage,
      now: () => simulator.now,
      enabledExecutionMode: "simulator",
    });
    const ticket = await enabled.acquire(
      "10000000-0000-4000-8000-000000000001",
      "enabled-simulator",
      request(),
    );
    expect((await enabled.reserveNext())?.ticketId).toBe(ticket.ticketId);
  });

  it("rotates consumers by the latest durable reservation event and keeps FIFO within each consumer", async () => {
    const { service, storage, now } = await fixture();
    const a1 = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "fair-a1",
      request(),
    );
    const a2 = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "fair-a2",
      request(),
    );
    const b1 = await service.acquire(
      "10000000-0000-4000-8000-000000000002",
      "fair-b1",
      request(),
    );
    await storage.run("UPDATE tickets SET created_at_ms=? WHERE id=?", [
      now - 3,
      a1.ticketId,
    ]);
    await storage.run("UPDATE tickets SET created_at_ms=? WHERE id=?", [
      now - 2,
      a2.ticketId,
    ]);
    await storage.run("UPDATE tickets SET created_at_ms=? WHERE id=?", [
      now - 1,
      b1.ticketId,
    ]);
    expect((await service.reserveNext())?.ticketId).toBe(a1.ticketId);
    // Consumer B gets its turn even though A's second request is older.
    expect((await service.reserveNext())?.ticketId).toBe(b1.ticketId);
    expect((await service.reserveNext())?.ticketId).toBe(a2.ticketId);
    expect(await service.reserveNext()).toBeNull();
  });

  it("continues reserving an accepted queued ticket after its consumer is disabled", async () => {
    const { service, storage } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "disabled-after-acceptance",
      request(),
    );
    await storage.run(
      "UPDATE consumers SET status='disabled',version=version+1 WHERE id='10000000-0000-4000-8000-000000000001'",
    );
    expect((await service.reserveNext())?.ticketId).toBe(ticket.ticketId);
  });
});

describe("queued scheduling explanations", () => {
  const consumerId = "10000000-0000-4000-8000-000000000001";

  it.each([
    ["pause", "UPDATE system_maintenance SET paused=1"],
    ["disk", "UPDATE system_maintenance SET disk_state='low'"],
    ["recovery", "UPDATE system_maintenance SET recovery_json='{}'"],
    [
      "node-health",
      "UPDATE nodes SET observed_health='degraded',version=version+1",
    ],
    [
      "node-admission",
      "UPDATE nodes SET admission='draining',version=version+1",
    ],
  ])(
    "preserves the %s admission gate while explaining a matching Node",
    async (gate, mutation) => {
      const { service, storage, now } = await fixture();
      const waiting = await service.acquire(consumerId, gate, request());
      await storage.run(mutation);
      expect(await service.reserveNext()).toBeNull();
      const code =
        gate === "node-health"
          ? "node_health_unavailable"
          : gate === "node-admission"
            ? "node_admission_blocked"
            : "controller_maintenance";
      expect(
        (
          await createTicketQueries(storage, () => now).get(
            consumerId,
            waiting.ticketId,
          )
        )?.scheduling,
      ).toMatchObject({
        matchingNodeCount: 1,
        reasonCodes: expect.arrayContaining([code]),
      });
      expect(
        await storage.get("SELECT count(*) AS n FROM allocations"),
      ).toMatchObject({ n: 0n });
      expect(
        await storage.get("SELECT count(*) AS n FROM capacity_claims"),
      ).toMatchObject({ n: 0n });
    },
  );

  it("reports a matching Node blocked by retained capacity and clears its explanation after capacity returns", async () => {
    const { service, storage, now } = await fixture();
    await service.acquire(consumerId, "capacity-first", heavierRequest(2000));
    const reserved = await service.reserveNext();
    expect(reserved).not.toBeNull();
    const waiting = await service.acquire(
      consumerId,
      "capacity-waiting",
      heavierRequest(2000),
    );
    expect(await service.reserveNext()).toBeNull();
    const queries = createTicketQueries(storage, () => now);
    expect(
      (await queries.get(consumerId, waiting.ticketId))?.scheduling,
    ).toMatchObject({
      checkedAt: new Date(now).toISOString(),
      matchingNodeCount: 1,
      reasonCodes: expect.arrayContaining(["capacity_exhausted"]),
    });
    await service.cancel(reserved!.ticketId, consumerId);
    // Cancellation keeps the claim occupied until cleanup confirms removal.
    expect(await service.reserveNext()).toBeNull();
    expect(
      (await queries.get(consumerId, waiting.ticketId))?.scheduling
        .matchingNodeCount,
    ).toBe(1);
    await storage.run(
      "UPDATE capacity_pools SET total_cpu_millis=5000,version=version+1",
    );
    expect((await service.reserveNext())?.ticketId).toBe(waiting.ticketId);
    expect(
      (await queries.get(consumerId, waiting.ticketId))?.scheduling.reasonCodes,
    ).toEqual([]);
  });

  it("counts distinct matching Nodes when multiple image variants are blocked", async () => {
    const { service, storage, now } = await fixture();
    const waiting = await service.acquire(consumerId, "variants", request());
    await storage.run(`INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,variant,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms)
      SELECT 'a0000000-0000-4000-8000-000000000002',image_version_id,backend_kind,environment_kind,architecture,guest_os,'second',artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms FROM image_artifacts`);
    await storage.run(
      "UPDATE machines SET admission='draining',version=version+1",
    );
    expect(await service.reserveNext()).toBeNull();
    expect(
      (
        await createTicketQueries(storage, () => now).get(
          consumerId,
          waiting.ticketId,
        )
      )?.scheduling,
    ).toMatchObject({
      matchingNodeCount: 1,
      reasonCodes: ["machine_admission_blocked"],
    });
  });

  it("reports missing verification for the frozen storage revision and reserves only after it is verified", async () => {
    const { service, storage, now } = await fixture();
    const waiting = await service.acquire(consumerId, "storage-waiting", {
      ...request(),
      storage: [
        {
          storageProfileId: "b0000000-0000-4000-8000-000000000001",
          authorizedSubpath: "project-a/work",
          mountPath: "/workspace/data",
          mode: "read_write",
        },
      ],
    });
    expect(await service.reserveNext()).toBeNull();
    expect(
      (
        await createTicketQueries(storage, () => now).get(
          consumerId,
          waiting.ticketId,
        )
      )?.scheduling,
    ).toMatchObject({
      matchingNodeCount: 0,
      reasonCodes: ["storage_profile_unverified"],
    });
    await storage.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.verifiedStorageProfileRevisionIds',json('[\"b0000000-0000-4000-8000-000000000002\"]')),version=version+1",
    );
    expect((await service.reserveNext())?.ticketId).toBe(waiting.ticketId);
  });

  it("reports the live active-ticket quota with matching capacity still available", async () => {
    const { service, storage, now } = await fixture();
    await storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxActiveTickets',1) WHERE id=?",
      [consumerId],
    );
    await service.acquire(consumerId, "quota-first", request());
    expect(await service.reserveNext()).not.toBeNull();
    const waiting = await service.acquire(
      consumerId,
      "quota-waiting",
      request(),
    );
    expect(await service.reserveNext()).toBeNull();
    expect(
      (
        await createTicketQueries(storage, () => now).get(
          consumerId,
          waiting.ticketId,
        )
      )?.scheduling,
    ).toMatchObject({
      matchingNodeCount: 1,
      reasonCodes: ["consumer_active_quota_exceeded"],
    });
  });
});

describe("SQLite Ticket admission", () => {
  it("replays by consumer/key, rejects changed bodies, and isolates owners", async () => {
    const { service, storage } = await fixture();
    const first = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "same",
      request(),
    );
    expect(
      await service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "same",
        request(),
      ),
    ).toMatchObject({ ticketId: first.ticketId, replayed: true });
    await expect(
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "same",
        request(901),
      ),
    ).rejects.toMatchObject({ code: "idempotency_key_reused" });
    const other = await service.acquire(
      "10000000-0000-4000-8000-000000000002",
      "same",
      request(),
    );
    expect(other.ticketId).not.toBe(first.ticketId);
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM events WHERE aggregate_type='ticket'",
      ),
    ).toMatchObject({ n: 2n });
  });
  it("checks idempotency before alias resolution and freezes accepted TTL", async () => {
    const { service, storage } = await fixture();
    const first = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "stable-key",
      request(),
    );
    await storage.run(
      "UPDATE image_aliases SET image_version_id='20000000-0000-4000-8000-000000000003' WHERE image_id='20000000-0000-4000-8000-000000000001' AND alias='stable'",
    );
    await storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxLeaseTtlSeconds',100) WHERE id='10000000-0000-4000-8000-000000000001'",
    );
    expect(
      await service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "stable-key",
        request(),
      ),
    ).toMatchObject({ ticketId: first.ticketId, replayed: true });
    const stored = await storage.get<{
      request_json: string;
      accepted_contract_json: string;
      image_version_id: string;
    }>(
      "SELECT request_json,accepted_contract_json,image_version_id FROM tickets WHERE id=?",
      [first.ticketId],
    );
    expect(stored?.image_version_id).toBe(
      "20000000-0000-4000-8000-000000000002",
    );
    expect(
      JSON.parse(stored?.request_json ?? "{}").lease.maximumTtlSeconds,
    ).toBe(1800);
    expect(
      JSON.parse(stored?.accepted_contract_json ?? "{}").selectionHash,
    ).toMatch(/^[a-f0-9]{64}$/);
  });
  it("freezes exact storage revision and rejects paths or modes outside its allowlist", async () => {
    const { sourceService: service, storage } = await fixture();
    const good = {
      ...request(),
      storage: [
        {
          storageProfileId: "b0000000-0000-4000-8000-000000000001",
          authorizedSubpath: "project-a/work",
          mountPath: "/workspace/data",
          mode: "read_write" as const,
        },
      ],
    };
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "storage-good",
      good,
    );
    const saved = await storage.get<{ accepted_contract_json: string }>(
      "SELECT accepted_contract_json FROM tickets WHERE id=?",
      [ticket.ticketId],
    );
    expect(
      JSON.parse(saved?.accepted_contract_json ?? "{}").storage[0],
    ).toMatchObject({
      storageProfileRevisionId: "b0000000-0000-4000-8000-000000000002",
      protocol: "nfs",
      approvedSourceRef: "nas://projects",
    });
    await expect(
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "storage-bad-path",
        {
          ...good,
          storage: [{ ...good.storage[0], authorizedSubpath: "other/path" }],
        },
      ),
    ).rejects.toThrow(/authorization/);
    await expect(
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "storage-traversal",
        {
          ...good,
          storage: [
            { ...good.storage[0], authorizedSubpath: "project-a/../escape" },
          ],
        },
      ),
    ).rejects.toThrow();
    await expect(
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "storage-bad-mode",
        { ...good, storage: [{ ...good.storage[0], mode: "read_only" }] },
      ),
    ).rejects.toThrow(/authorization/);
  });
  it("reserves against the live SQLite capacity pool and links ticket, allocation, claim, and event atomically", async () => {
    const { service, storage } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "reserve",
      request(),
    );
    const reservation = await service.reserveNext();
    expect(reservation?.ticketId).toBe(ticket.ticketId);
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "reserved" });
    expect(
      await storage.get(
        "SELECT state,cpu_millis FROM capacity_claims WHERE allocation_id=?",
        [reservation?.allocationId],
      ),
    ).toMatchObject({ state: "reserved", cpu_millis: 1000n });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM events WHERE aggregate_id=? AND event_type='ticket.reserved'",
        [ticket.ticketId],
      ),
    ).toMatchObject({ n: 1n });
  });
  it("reserves an earlier healthy Ticket without reading a later invalid queued payload", async () => {
    const { service, storage, now } = await fixture();
    const consumerId = "10000000-0000-4000-8000-000000000001";
    const healthy = await service.acquire(
      consumerId,
      "healthy-first",
      request(),
    );
    const laterTicketId = "ee2f9478-249f-4fe1-aa37-f0784c344deb";
    await storage.run(
      `INSERT INTO tickets(id,consumer_id,image_version_id,network_profile_revision_id,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,created_at_ms,updated_at_ms,queue_deadline_ms)
       SELECT ?,consumer_id,image_version_id,network_profile_revision_id,'{}',request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,?,?,queue_deadline_ms
       FROM tickets WHERE id=?`,
      [laterTicketId, now + 1, now + 1, healthy.ticketId],
    );

    expect(await service.reserveNext()).toMatchObject({
      ticketId: healthy.ticketId,
    });
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        laterTicketId,
      ]),
    ).toMatchObject({ phase: "queued" });
  });

  it("reserves an earlier healthy candidate without reading a later invalid artifact recipe", async () => {
    const { service, storage } = await fixture();
    const artifactId = "a0000000-0000-4000-8000-000000000002";
    await storage.run(
      `INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms)
       SELECT ?,image_version_id,backend_kind,environment_kind,'arm64',guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms
       FROM image_artifacts WHERE id='a0000000-0000-4000-8000-000000000001'`,
      [artifactId],
    );
    const consumerId = "10000000-0000-4000-8000-000000000001";
    const ticket = await service.acquire(
      consumerId,
      "healthy-candidate-first",
      request(),
    );
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM tickets t, json_each(t.request_json,'$.allowedArchitectures') a WHERE t.id=? AND a.value='arm64'",
        [ticket.ticketId],
      ),
    ).toMatchObject({ n: 1n });
    await storage.run(
      "UPDATE image_artifacts SET access_recipe_json='[]' WHERE id=?",
      [artifactId],
    );

    const reservation = await service.reserveNext();
    expect(reservation).toMatchObject({ ticketId: ticket.ticketId });
    expect(
      await storage.get(
        "SELECT image_artifact_id FROM allocations WHERE id=?",
        [reservation?.allocationId],
      ),
    ).toMatchObject({
      image_artifact_id: "a0000000-0000-4000-8000-000000000001",
    });
  });

  it("skips a Ticket whose queue deadline passes while waiting for the SQLite write lock", async () => {
    const { dir, now, service, storage } = await fixture(
      undefined,
      Date.now(),
      openStorageForWriteLockTest,
    );
    const consumerId = "10000000-0000-4000-8000-000000000001";
    const early = await service.acquire(
      consumerId,
      "expires-while-locked",
      request(),
    );
    const later = await service.acquire(
      consumerId,
      "still-eligible",
      request(),
    );
    const deadline = Date.now() + 1_000;
    await storage.run(
      "UPDATE tickets SET created_at_ms=?,queue_deadline_ms=? WHERE id=?",
      [now - 1, deadline, early.ticketId],
    );
    const before = await storage.get(
      "SELECT revision,snapshot_json FROM foundation_ticket_ledgers WHERE id=?",
      [early.ticketId],
    );
    expect(before).toMatchObject({ revision: 1n });
    const posted = Promise.withResolvers<number>();
    const commit = storage.commitFoundationTicket.bind(storage);
    storage.commitFoundationTicket = (write) => {
      const attempt = commit(write);
      if (write.ledgerId === early.ticketId) posted.resolve(Date.now());
      return attempt;
    };

    const writer = new Database(join(dir, "hitchlet.sqlite"), {
      fileMustExist: true,
    });
    try {
      writer.exec("BEGIN IMMEDIATE");
      const scheduling = service.reserveNext();
      const postedAt = await Promise.race([
        posted.promise,
        scheduling.then(() => {
          throw new Error(
            "Scheduler finished without attempting the first reservation",
          );
        }),
      ]);
      expect(postedAt).toBeLessThan(deadline);

      // The preceding commit and this read share SQLite's one worker queue. The read can only finish after the blocked writer.
      const behindCommit = storage.get("SELECT 1");
      const aheadOfRelease = await Promise.race([
        behindCommit.then(() => true),
        delay(Math.max(0, deadline - Date.now()) + 20, false),
      ]);
      expect(aheadOfRelease).toBe(false);
      expect(Date.now()).toBeGreaterThanOrEqual(deadline);

      writer.exec("ROLLBACK");
      await behindCommit;
      expect(await scheduling).toMatchObject({ ticketId: later.ticketId });
    } finally {
      if (writer.inTransaction) writer.exec("ROLLBACK");
      writer.close();
      storage.commitFoundationTicket = commit;
    }

    expect(
      await storage.get("SELECT phase,version FROM tickets WHERE id=?", [
        early.ticketId,
      ]),
    ).toEqual({ phase: "queued", version: 1n });
    expect(
      await storage.get(
        "SELECT revision,snapshot_json FROM foundation_ticket_ledgers WHERE id=?",
        [early.ticketId],
      ),
    ).toEqual(before);
    expect(
      await storage.all(
        "SELECT ticket_id FROM allocations WHERE purpose='tenant'",
      ),
    ).toEqual([{ ticket_id: later.ticketId }]);
    expect(await storage.all("SELECT ticket_id FROM leases")).toEqual([
      { ticket_id: later.ticketId },
    ]);
    expect(
      await storage.get("SELECT count(*) AS n FROM capacity_claims"),
    ).toEqual({ n: 1n });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM operations WHERE kind='allocation.provision'",
      ),
    ).toEqual({ n: 1n });
    expect(
      await storage.all(
        "SELECT aggregate_id FROM events WHERE event_type='ticket.reserved'",
      ),
    ).toEqual([{ aggregate_id: later.ticketId }]);
  });

  it("serializes concurrent requests for the last capacity and leaves the loser queued", async () => {
    const { service, storage } = await fixture();
    const [left, right] = await Promise.all([
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "left",
        heavierRequest(2000),
      ),
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "right",
        heavierRequest(2000),
      ),
    ]);
    const outcomes = await Promise.all([
      service.reserveNext(),
      service.reserveNext(),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM allocations WHERE purpose='tenant'",
      ),
    ).toMatchObject({ n: 1n });
    expect(
      await storage.get(
        "SELECT sum(cpu_millis) AS n FROM capacity_claims WHERE state<>'released'",
      ),
    ).toMatchObject({ n: 2000n });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM tickets WHERE phase='queued' AND id IN (?,?)",
        [left.ticketId, right.ticketId],
      ),
    ).toMatchObject({ n: 1n });
  });
  it("concurrently replays one owner-scoped idempotency key as one ticket", async () => {
    const { service, storage } = await fixture();
    const outcomes = await Promise.all([
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "parallel-key",
        request(),
      ),
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "parallel-key",
        request(),
      ),
    ]);
    expect(outcomes[0]?.ticketId).toBe(outcomes[1]?.ticketId);
    expect(outcomes.filter((x) => x.replayed)).toHaveLength(1);
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM tickets WHERE consumer_id='10000000-0000-4000-8000-000000000001'",
      ),
    ).toMatchObject({ n: 1n });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM events WHERE event_type='ticket.queued'",
      ),
    ).toMatchObject({ n: 1n });
  });
  it("applies consumer active-ticket quota inside the reservation transaction", async () => {
    const { service, storage } = await fixture();
    await storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxActiveTickets',1) WHERE id='10000000-0000-4000-8000-000000000001'",
    );
    const [left, right] = await Promise.all([
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "q-left",
        request(),
      ),
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "q-right",
        request(),
      ),
    ]);
    const outcomes = await Promise.all([
      service.reserveNext(),
      service.reserveNext(),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM tickets WHERE phase='reserved' AND id IN (?,?)",
        [left.ticketId, right.ticketId],
      ),
    ).toMatchObject({ n: 1n });
  });
  it.each([
    { quota: 2500, reserved: 1 },
    { quota: 4000, reserved: 2 },
  ])(
    "applies a $quota mCPU consumer quota atomically across concurrent reservations",
    async ({ quota, reserved }) => {
      const { service, storage } = await fixture();
      // Both requests fit the pool after its 1000m system reserve. Only the consumer quota varies.
      await storage.run(
        "UPDATE capacity_pools SET total_cpu_millis=6000,version=version+1",
      );
      await storage.run(
        "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxResources.cpuMillis',CAST(? AS INTEGER)) WHERE id='10000000-0000-4000-8000-000000000001'",
        [quota],
      );
      const [left, right] = await Promise.all([
        service.acquire(
          "10000000-0000-4000-8000-000000000001",
          "resource-left",
          heavierRequest(2000),
        ),
        service.acquire(
          "10000000-0000-4000-8000-000000000001",
          "resource-right",
          heavierRequest(2000),
        ),
      ]);
      const outcomes = await Promise.all([
        service.reserveNext(),
        service.reserveNext(),
      ]);
      expect(outcomes.filter(Boolean)).toHaveLength(reserved);
      expect(
        await storage.get(
          "SELECT sum(cpu_millis) AS n FROM capacity_claims c JOIN allocations a ON a.id=c.allocation_id JOIN tickets t ON t.id=a.ticket_id WHERE t.consumer_id='10000000-0000-4000-8000-000000000001' AND c.state<>'released'",
        ),
      ).toMatchObject({ n: BigInt(2000 * reserved) });
      expect(
        await storage.get(
          "SELECT count(*) AS n FROM tickets WHERE phase='queued' AND id IN (?,?)",
          [left.ticketId, right.ticketId],
        ),
      ).toMatchObject({ n: BigInt(2 - reserved) });
    },
  );
  it("rolls the full reservation back when a later event write fails", async () => {
    const { service, storage } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "rollback",
      request(),
    );
    await storage.run(
      "CREATE TRIGGER fail_reserved_event BEFORE INSERT ON events WHEN NEW.event_type='ticket.reserved' BEGIN SELECT RAISE(ABORT,'forced event failure'); END",
    );
    await expect(service.reserveNext()).rejects.toThrow();
    expect(
      await storage.get("SELECT phase,version FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "queued", version: 1n });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM allocations WHERE ticket_id=?",
        [ticket.ticketId],
      ),
    ).toMatchObject({ n: 0n });
    expect(
      await storage.get("SELECT count(*) AS n FROM leases WHERE ticket_id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ n: 0n });
    expect(
      await storage.get("SELECT count(*) AS n FROM capacity_claims"),
    ).toMatchObject({ n: 0n });
    expect(
      await storage.get(
        "SELECT version FROM capacity_pools WHERE id='90000000-0000-4000-8000-000000000001'",
      ),
    ).toMatchObject({ version: 1n });
  });
  it("keeps expected-off nodes queued until verified wake and healthy observations exist", async () => {
    const { service, storage, now } = await fixture();
    await storage.run(
      "UPDATE machines SET observed_power='unknown',power_lifecycle='off_expected',power_cycle_id='cycle-unverified',power_transition_id='transition-unverified',shutdown_accepted_at_ms=?,wake_not_before_ms=?,power_transition_deadline_ms=?,version=version+1 WHERE id='50000000-0000-4000-8000-000000000001'",
      [now - 120_000, now, now + 600_000],
    );
    await storage.run(
      "UPDATE nodes SET observed_health='unknown',version=version+1 WHERE id='40000000-0000-4000-8000-000000000001'",
    );
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "offline-unverified",
      request(),
    );
    expect(await service.reserveNext()).toBeNull();
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "queued" });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM allocations WHERE purpose='tenant'",
      ),
    ).toMatchObject({ n: 0n });
    expect(await storage.get("SELECT count(*) AS n FROM leases")).toMatchObject(
      { n: 0n },
    );
  });
  it("coalesces eligible demand without preallocating and excludes the failed wake in the same Ticket window", async () => {
    const { service, storage, now } = await fixture();
    const machine = "50000000-0000-4000-8000-000000000001";
    const owner = "10000000-0000-4000-8000-000000000001";
    await storage.run(
      `UPDATE machines SET observed_power='unknown',power_lifecycle='off_expected',power_cycle_id='cycle',power_transition_id='shutdown',shutdown_accepted_at_ms=?,wake_not_before_ms=?,power_transition_deadline_ms=?,power_stop_reason='energy',energy_settings_json=?,version=version+1 WHERE id=?`,
      [
        now - 60000,
        now - 30000,
        now + 300000,
        JSON.stringify({
          energySaving: true,
          wol: {
            broadcastAddress: "192.168.0.255",
            macAddress: "11:22:33:44:55:66",
          },
        }),
        machine,
      ],
    );
    await storage.run(
      "UPDATE nodes SET observed_health='lost' WHERE machine_id=?",
      [machine],
    );
    await storage.run(
      "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
      ["energy-test", now],
    );
    const a = await service.acquire(owner, "energy-1", request());
    const b = await service.acquire(owner, "energy-2", request());
    const before = await storage.all(
      "SELECT id,queue_deadline_ms,phase FROM tickets ORDER BY id",
    );
    expect(await service.reserveNext()).toBeNull();
    expect(await service.reserveNext()).toBeNull();
    expect(
      await storage.all(
        "SELECT id,queue_deadline_ms,phase FROM tickets ORDER BY id",
      ),
    ).toEqual(before);
    const operations = await storage.all<{ id: string; result_json: string }>(
      "SELECT id,result_json FROM operations WHERE kind='environment.power'",
    );
    expect(operations).toHaveLength(1);
    expect(JSON.parse(operations[0]!.result_json).waiting.sort()).toEqual(
      [a.ticketId, b.ticketId].sort(),
    );
    for (const table of ["leases", "allocations", "capacity_claims"])
      expect(await storage.all("SELECT * FROM " + table)).toEqual([]);
    const energy = new SQLiteEnergyStore(storage);
    const planned = await energy.operation(operations[0]!.id, now);
    const previous = await storage.get<{ quota_json: string }>(
      "SELECT quota_json FROM consumers WHERE id=?",
      [owner],
    );
    await storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxActiveTickets',0) WHERE id=?",
      [owner],
    );
    expect(
      await energy.dispatch(await energy.read(machine, now), planned!),
    ).toBe(false);
    await storage.run("UPDATE consumers SET quota_json=? WHERE id=?", [
      previous!.quota_json,
      owner,
    ]);
    expect(
      await energy.dispatch(await energy.read(machine, now), planned!),
    ).toBe(true);
    await storage.run("UPDATE operations SET state='failed' WHERE id=?", [
      operations[0]!.id,
    ]);
    expect(await service.reserveNext()).toBeNull();
    expect(
      await storage.all(
        "SELECT id FROM operations WHERE kind='environment.power'",
      ),
    ).toHaveLength(1);
    await storage.run(
      "UPDATE machines SET observed_power='on',power_lifecycle='idle',power_stop_reason=NULL WHERE id=?",
      [machine],
    );
    await storage.run(
      "UPDATE nodes SET observed_health='healthy',observed_at_ms=? WHERE machine_id=?",
      [now, machine],
    );
    expect(await service.reserveNext()).toMatchObject({
      ticketId: expect.any(String),
    });
  });
  it("keeps manual inventory offline queued despite old wake evidence, then reserves and binds after manual online observation", async () => {
    const { service, storage, now } = await fixture();
    await storage.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO policies(id,name,kind,config_json,created_at_ms,updated_at_ms) VALUES('70000000-0000-4000-8000-000000000003','wake','machine',?,?,?)",
        params: [
          JSON.stringify({
            enabled: true,
            dryRun: false,
            wakeOnDemand: true,
            maximumWakeAttempts: 3,
            permitForcedPhysicalPowerOff: false,
          }),
          now,
          now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO agents(id,machine_id,kind,credential_hash) VALUES('70000000-0000-4000-8000-000000000005','50000000-0000-4000-8000-000000000001','host','hash')",
      },
      {
        kind: "run",
        sql: "INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,created_at_ms,updated_at_ms) VALUES('70000000-0000-4000-8000-000000000006','50000000-0000-4000-8000-000000000001',1,1,'machine.shutdown','cycle-1','shutdown-cycle-1','succeeded',?,'{}',?,?,?)",
        params: ["a".repeat(64), now, now, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO agent_commands(id,agent_id,operation_id,sequence,controller_epoch,machine_epoch,kind,payload_json,request_hash,state,not_after_ms,created_at_ms) VALUES('70000000-0000-4000-8000-000000000007','70000000-0000-4000-8000-000000000005','70000000-0000-4000-8000-000000000006',1,1,1,'machine.shutdown','{}',?,'completed',?,?)",
        params: ["a".repeat(64), now + 60_000, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO agent_receipts(id,command_id,agent_id,agent_boot_id,receipt_sequence,phase,request_hash,result_json,observed_at_ms,received_at_ms) VALUES('70000000-0000-4000-8000-000000000008','70000000-0000-4000-8000-000000000007','70000000-0000-4000-8000-000000000005','boot-1',0,'accepted',?,'{}',?,?)",
        params: ["a".repeat(64), now, now],
      },
      {
        kind: "run",
        sql: "UPDATE machines SET observed_power='unknown',power_lifecycle='off_expected',power_cycle_id='cycle-1',power_transition_id='shutdown-1',shutdown_operation_id='70000000-0000-4000-8000-000000000006',accepted_shutdown_receipt_id='70000000-0000-4000-8000-000000000008',shutdown_accepted_at_ms=?,wake_not_before_ms=?,power_transition_deadline_ms=?,policy_id='70000000-0000-4000-8000-000000000003',capabilities_json=?,version=version+1 WHERE id='50000000-0000-4000-8000-000000000001'",
        params: [
          now - 120_000,
          now,
          now + 600_000,
          JSON.stringify({
            coldBoot: "verified",
            wolWhilePossiblyOn: "verified",
            wakeFromSleep: "unsupported",
            wakeRouteRef: "wol-route",
            verificationReportIds: ["70000000-0000-4000-8000-000000000004"],
          }),
        ],
      },
      {
        kind: "run",
        sql: "UPDATE nodes SET observed_health='unknown',version=version+1 WHERE id='40000000-0000-4000-8000-000000000001'",
      },
    ]);
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "verified-cold-wake",
      request(),
    );
    expect(await service.reserveNext()).toBeNull();
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "queued" });
    await storage.run(
      "UPDATE machines SET observed_power='on',power_lifecycle='idle',version=version+1 WHERE id='50000000-0000-4000-8000-000000000001'",
    );
    await storage.run(
      "UPDATE nodes SET observed_health='healthy',observed_at_ms=?,version=version+1 WHERE id='40000000-0000-4000-8000-000000000001'",
      [now],
    );
    const allocation = await service.reserveNext();
    expect(allocation?.ticketId).toBe(ticket.ticketId);
    expect(
      await storage.get(
        "SELECT state,claim_by_ms,expires_at_ms FROM leases WHERE ticket_id=?",
        [ticket.ticketId],
      ),
    ).toMatchObject({ state: "pending", expires_at_ms: null });
    await storage.run(
      "UPDATE machines SET observed_power='on',power_lifecycle='idle',out_of_band_evidence_id=NULL,version=version+1 WHERE id='50000000-0000-4000-8000-000000000001'",
    );
    await storage.run(
      "UPDATE nodes SET observed_health='healthy',observed_at_ms=?,version=version+1 WHERE id='40000000-0000-4000-8000-000000000001'",
      [now],
    );
    const contractId = "a0000000-0000-4000-8000-000000000010";
    const { store, binding } = await prepareProvisionBinding(
      storage,
      allocation?.allocationId,
      contractId,
      now,
      "1".repeat(64),
    );
    await store.bindResolvedContract(binding);
    expect(
      await storage.get(
        "SELECT resolved_provision_contract_id FROM allocations WHERE id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ resolved_provision_contract_id: contractId });
  });
  it("keeps unknown claims occupied and subtracts platform reserve once per pool", async () => {
    const { service, storage } = await fixture();
    const first = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "unknown-1",
      heavierRequest(2000),
    );
    const reservation = await service.reserveNext();
    expect(reservation?.ticketId).toBe(first.ticketId);
    await storage.run(
      "UPDATE capacity_claims SET state='quarantined' WHERE allocation_id=?",
      [reservation?.allocationId],
    );
    const second = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "unknown-2",
      heavierRequest(2000),
    );
    expect(await service.reserveNext()).toBeNull();
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM allocations WHERE purpose='tenant'",
      ),
    ).toMatchObject({ n: 1n });
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        second.ticketId,
      ]),
    ).toMatchObject({ phase: "queued" });
  });
  it("subtracts the system and human-reserved pool budget exactly once", async () => {
    const { service, storage } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "reserve-after-platform",
      heavierRequest(3000),
    );
    expect((await service.reserveNext())?.ticketId).toBe(ticket.ticketId);
    expect(
      await storage.get(
        "SELECT cpu_millis FROM capacity_claims WHERE pool_id='90000000-0000-4000-8000-000000000001' AND state<>'released'",
      ),
    ).toMatchObject({ cpu_millis: 3000n });
  });
  it("does not double charge a child-pool tenant claim to its root budget", async () => {
    const { service, storage, now } = await fixture();
    await addChildNode(storage, now);
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "child",
      heavierRequest(2000),
    );
    const allocation = await service.reserveNext();
    expect(allocation?.ticketId).toBe(ticket.ticketId);
    expect(allocation?.nodeId).toBe("40000000-0000-4000-8000-000000000002");
    expect(
      await storage.get(
        "SELECT sum(cpu_millis) AS n FROM capacity_claims WHERE pool_id='90000000-0000-4000-8000-000000000001' AND state<>'released'",
      ),
    ).toMatchObject({ n: 3000n });
    expect(
      await storage.get(
        "SELECT sum(cpu_millis) AS n FROM capacity_claims WHERE pool_id='90000000-0000-4000-8000-000000000002' AND state<>'released'",
      ),
    ).toMatchObject({ n: 2000n });
    const projection = (
      await new SQLiteMachineNodeStore(
        storage,
        () => now,
      ).listMachineDependencies()
    )[0]!;
    expect(projection.physicalUsage.cpuMillis).toBe(3000);
    expect(projection.workloadUsage.cpuMillis).toBe(2000);
    expect(
      projection.dependencyTree.find(
        (item) => item.id === "90000000-0000-4000-8000-000000000002",
      )?.parentKey,
    ).toBe("allocation:a0000000-0000-4000-8000-000000000004");
  });
  it("does not reserve from a child pool when its infrastructure parent is stopped", async () => {
    const { service, storage, now } = await fixture();
    await addChildNode(storage, now, "stopped");
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "child-parent-stopped",
      heavierRequest(2000),
    );
    expect(await service.reserveNext()).toBeNull();
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "queued" });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM allocations WHERE purpose='tenant'",
      ),
    ).toMatchObject({ n: 0n });
  });
  it("binds the verified provision contract once with ticket, node, generation, control, and frozen-selection CAS", async () => {
    const { service, storage, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "bind",
      request(),
    );
    const allocation = await service.reserveNext();
    expect(
      await storage.get(
        "SELECT resolved_provision_contract_id FROM allocations WHERE id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ resolved_provision_contract_id: null });
    const cid = "a0000000-0000-4000-8000-000000000002";
    const { store, binding } = await prepareProvisionBinding(
      storage,
      allocation?.allocationId,
      cid,
      now,
      "b".repeat(64),
    );
    await expect(
      store.bindResolvedContract({ ...binding, selectionHash: "c".repeat(64) }),
    ).rejects.toThrow();
    await store.bindResolvedContract(binding);
    await expect(store.bindResolvedContract(binding)).rejects.toThrow();
    expect(
      await storage.get(
        "SELECT resolved_provision_contract_id FROM allocations WHERE id=?",
        [binding.allocationId],
      ),
    ).toMatchObject({ resolved_provision_contract_id: cid });
  });
  it("rejects binding until the reserved node has fresh healthy and online evidence", async () => {
    const { service, storage, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "bind-health",
      request(),
    );
    const allocation = await service.reserveNext();
    const cid = "a0000000-0000-4000-8000-000000000009";
    const { store, binding } = await prepareProvisionBinding(
      storage,
      allocation?.allocationId,
      cid,
      now,
      "f".repeat(64),
    );
    await storage.run(
      "UPDATE nodes SET observed_health='unknown',version=version+1 WHERE id=?",
      [allocation?.nodeId],
    );
    await expect(
      store.bindResolvedContract({
        ...binding,
        nodeVersion: binding.nodeVersion + 1,
      }),
    ).rejects.toThrow();
    expect(
      await storage.get(
        "SELECT resolved_provision_contract_id FROM allocations WHERE id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ resolved_provision_contract_id: null });
  });
  it("cancellation fences a delayed provision-contract bind and preserves its claim", async () => {
    const { service, storage, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "cancel-bind",
      request(),
    );
    const allocation = await service.reserveNext();
    const cid = "a0000000-0000-4000-8000-000000000003";
    const { store, binding } = await prepareProvisionBinding(
      storage,
      allocation?.allocationId,
      cid,
      now,
      "d".repeat(64),
    );
    await service.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    await expect(store.bindResolvedContract(binding)).rejects.toThrow();
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "releasing" });
    expect(
      await storage.get(
        "SELECT resolved_provision_contract_id,control_version FROM allocations WHERE id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({
      resolved_provision_contract_id: null,
      control_version: 2n,
    });
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "reserved" });
  });
  it("stores no ticket or event when the queued quota guard fails", async () => {
    const { service, storage } = await fixture();
    await storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxQueuedTickets',0) WHERE id='10000000-0000-4000-8000-000000000001'",
    );
    await expect(
      service.acquire(
        "10000000-0000-4000-8000-000000000001",
        "full",
        request(),
      ),
    ).rejects.toThrow();
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM tickets WHERE consumer_id='10000000-0000-4000-8000-000000000001'",
      ),
    ).toMatchObject({ n: 0n });
  });
});

describe("persistent simulator lifecycle", () => {
  it("projects fresh, stale and future observations using the Ticket reader's clock", async () => {
    const { service, storage, dir, now } = await fixture();
    const owner: string = "10000000-0000-4000-8000-000000000001";
    const otherOwner: string = "10000000-0000-4000-8000-000000000002";
    const { ticketId } = await service.acquire(owner, "health-view", request());
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    expect(operation).toBeDefined();
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(join(dir, "health-external")),
      installationId: "test-installation",
      now: () => now,
    }).run(operation!.id);
    await storage.run(
      "UPDATE nodes SET observed_health='degraded',observed_at_ms=? WHERE id=?",
      [now, allocation?.nodeId],
    );

    const observedAt: string = new Date(now).toISOString();
    let readAt: number = now + 45_000;
    const queries = createTicketQueries(storage, (): number => readAt);
    expect(await queries.get(owner, ticketId)).toMatchObject({
      phase: "ready",
      health: { state: "degraded", observedAt, reasonCodes: ["node_degraded"] },
    });
    readAt = now + NODE_OBSERVATION_MAX_AGE_MS;
    expect(await queries.getAny(ticketId)).toMatchObject({
      health: {
        state: "unknown",
        observedAt,
        reasonCodes: ["observation_stale"],
      },
    });
    readAt = now - 1;
    expect(await queries.get(owner, ticketId)).toMatchObject({
      health: {
        state: "unknown",
        observedAt,
        reasonCodes: ["observation_unavailable"],
      },
    });
    expect(await queries.get(otherOwner, ticketId)).toBeNull();
  });

  it("review: separates native resource provider ids from UUID primary keys, preserves parent links and evidence, and projects blocked cleanup using UUIDs", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "native-resource-identity",
      request(),
    );
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation!.allocationId],
    );
    const external = join(dir, "native-resource-external");
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(external),
      installationId: "test-installation",
      now: () => now,
    }).run(operation!.id);
    const before = await storage.all<{
      id: string;
      provider_id: string;
      parent_resource_id: string | null;
      kind: string;
      allocation_id: string;
      node_id: string;
      generation: bigint;
      ownership: string;
      ownership_json: string;
      details_json: string;
    }>("SELECT * FROM managed_resources ORDER BY kind");
    expect(
      before.every(
        (r) => /^[a-f0-9-]{36}$/.test(r.id) && r.id !== r.provider_id,
      ),
    ).toBe(true);
    const preserved = before.find((r) => r.kind === "container")!,
      parent = before.find((r) => r.kind === "network_policy")!,
      child = before.find((r) => r.kind === "endpoint")!;
    const evidence = await storage.get(
      "SELECT actual_resources_json FROM allocations WHERE id=?",
      [allocation!.allocationId],
    );
    await storage.run(
      "UPDATE managed_resources SET parent_resource_id=? WHERE id=?",
      [parent.id, child.id],
    );
    child.parent_resource_id = parent.id;
    await storage.close();
    const recovered = await openStorage(dir);
    opened.push(recovered);
    const after = await recovered.all<{
      id: string;
      provider_id: string;
      parent_resource_id: string | null;
    }>(
      "SELECT id,provider_id,parent_resource_id FROM managed_resources ORDER BY provider_id",
    );
    expect(after.every((r) => /^[a-f0-9-]{36}$/.test(r.id))).toBe(true);
    expect(after).toEqual(
      before
        .map(({ id, provider_id, parent_resource_id }) => ({
          id,
          provider_id,
          parent_resource_id,
        }))
        .sort((left, right) =>
          left.provider_id < right.provider_id
            ? -1
            : left.provider_id > right.provider_id
              ? 1
              : 0,
        ),
    );
    expect(after.find((r) => r.provider_id === preserved.provider_id)!.id).toBe(
      preserved.id,
    );
    expect(
      after.find((r) => r.provider_id === child.provider_id)!
        .parent_resource_id,
    ).toBe(after.find((r) => r.provider_id === parent.provider_id)!.id);
    expect(await recovered.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(
      await recovered.get(
        "SELECT actual_resources_json FROM allocations WHERE id=?",
        [allocation!.allocationId],
      ),
    ).toEqual(evidence);
    const store = new SQLiteOperationStore(
      recovered,
      executionCreateJournalPolicy,
    );
    for (const r of before)
      await store.recordResource({
        id: r.provider_id,
        allocationId: r.allocation_id,
        nodeId: r.node_id,
        generation: Number(r.generation),
        kind: r.kind,
        ownership: r.ownership,
        identity: JSON.parse(r.ownership_json) as Record<string, unknown>,
        details: JSON.parse(r.details_json) as Record<string, unknown>,
        observedAtMs: now + 1,
      });
    expect(
      await recovered.all(
        "SELECT id,provider_id,parent_resource_id FROM managed_resources ORDER BY provider_id",
      ),
    ).toEqual(after);
    const native = await store.cleanupResources(allocation!.allocationId, 1);
    expect(native.map((r) => r.id).sort()).toEqual(
      before.map((r) => r.provider_id).sort(),
    );
    const resumed = createTicketService({
      storage: recovered,
      now: () => now + 1,
    });
    const second = await resumed.acquire(
      "10000000-0000-4000-8000-000000000001",
      "native-owner-conflict",
      request(),
    );
    const secondAllocation = await resumed.reserveNext();
    expect(secondAllocation!.ticketId).toBe(second.ticketId);
    const resource = before[0]!;
    await expect(
      store.recordResource({
        id: resource.provider_id,
        allocationId: secondAllocation!.allocationId,
        nodeId: resource.node_id,
        generation: 1,
        kind: resource.kind,
        ownership: resource.ownership,
        identity: JSON.parse(resource.ownership_json) as Record<
          string,
          unknown
        >,
        details: JSON.parse(resource.details_json) as Record<string, unknown>,
        observedAtMs: now + 1,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    await resumed.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await recovered.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation!.allocationId],
    );
    await createOperationWorker({
      storage: recovered,
      execution: new PersistentSimulator(external, "delete_failure"),
      installationId: "test-installation",
      now: () => now + 1,
    }).run(cleanup!.id);
    const view = await createTicketQueries(recovered, () => now + 1).getAny(
      ticket.ticketId,
    );
    expect(view!.phase).toBe("releasing");
    expect(view!.cleanupBlockedResources.length).toBeGreaterThan(0);
    for (const item of view!.cleanupBlockedResources)
      expect(after.some((r) => r.id === item.managedResourceId)).toBe(true);
    await recovered.close();
    const restarted = await openStorage(dir);
    opened.push(restarted);
    expect(
      await restarted.all(
        "SELECT id,provider_id,parent_resource_id FROM managed_resources WHERE allocation_id=? ORDER BY provider_id",
        [allocation!.allocationId],
      ),
    ).toEqual(after);
  });

  it("review: two allocations of the same FrozenSelection have independent manifest identities and actual inventory digests", async () => {
    const { service, storage, dir, now } = await fixture();
    const simulator = new PersistentSimulator(join(dir, "shared-selection"));
    const worker = createOperationWorker({
      storage,
      execution: simulator,
      installationId: "test-installation",
      now: () => now,
    });
    const tickets = [];
    for (const key of ["manifest-one", "manifest-two"]) {
      const ticket = await service.acquire(
        "10000000-0000-4000-8000-000000000001",
        key,
        request(),
      );
      tickets.push(ticket.ticketId);
      const allocation = await service.reserveNext();
      const op = await storage.get<{ id: string }>(
        "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
        [allocation!.allocationId],
      );
      expect(await worker.run(op!.id)).toBe(true);
    }
    const rows = await storage.all<{
      manifest_id: string;
      selection_hash: string;
      actual_resources_json: string;
      phase: string;
    }>(
      "SELECT a.manifest_id,c.selection_hash,a.actual_resources_json,t.phase FROM allocations a JOIN tickets t ON t.id=a.ticket_id JOIN resolved_provision_contracts c ON c.id=a.resolved_provision_contract_id ORDER BY a.id",
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.phase === "ready")).toBe(true);
    expect(rows[0]!.selection_hash).toBe(rows[1]!.selection_hash);
    expect(rows[0]!.manifest_id).not.toBe(rows[1]!.manifest_id);
    const receipts = rows.map(
      (r) => JSON.parse(r.actual_resources_json).receipt,
    );
    expect(receipts[0].manifestHash).not.toBe(receipts[1].manifestHash);
    for (let i = 0; i < rows.length; i++) {
      expect(rows[i]!.manifest_id).toBe(receipts[i].manifestId);
      expect(receipts[i].manifestHash).toMatch(/^[a-f0-9]{64}$/);
      expect(receipts[i].manifestHash).not.toBe(rows[i]!.selection_hash);
    }
  });

  it("review: exhausted provisioning can finish read-only readiness without another create or stale success diagnostic", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "ready-after-exhaustion",
      request(),
    );
    const allocation = await service.reserveNext();
    const op = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation!.allocationId],
    );
    const simulator = new PersistentSimulator(join(dir, "exhausted-ready"));
    const realReady = simulator.ready.bind(simulator),
      realCreate = simulator.create.bind(simulator);
    let readyCalls = 0,
      createCalls = 0,
      clock = now;
    simulator.create = async (...args) => {
      createCalls++;
      return realCreate(...args);
    };
    simulator.ready = async (...args) => {
      readyCalls++;
      if (readyCalls <= 4) throw new Error("transient ready transport");
      return realReady(...args);
    };
    const worker = createOperationWorker({
      storage,
      execution: simulator,
      installationId: "test-installation",
      now: () => clock,
    });
    for (let i = 0; i < 5; i++) {
      await worker.run(op!.id);
      clock += 20_000;
    }
    expect(readyCalls).toBe(5);
    expect(createCalls).toBe(4);
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "ready" });
    const result = await storage.get<{ state: string; result_json: string }>(
      "SELECT state,result_json FROM operations WHERE id=?",
      [op!.id],
    );
    expect(result!.state).toBe("succeeded");
    expect(JSON.parse(result!.result_json).diagnostic).toBeUndefined();
    expect(JSON.parse(result!.result_json).code).toBeUndefined();
  });

  it("review: exhausted cleanup retains capacity but is still inspected at low frequency", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "review-exhausted",
      request(),
    );
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simRoot = join(dir, "sim-exhausted");
    let clock = now;
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simRoot),
      installationId: "test-installation",
      now: () => clock,
    }).run(operation?.id ?? "");
    await service.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    const failing = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simRoot, "delete_failure"),
      installationId: "test-installation",
      now: () => clock,
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      await failing.run(cleanup?.id ?? "");
      clock += 300_001;
    }
    expect(
      await storage.get("SELECT state FROM operations WHERE id=?", [
        cleanup?.id,
      ]),
    ).toMatchObject({ state: "failed" });
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).not.toMatchObject({ state: "released" });
    const recoveredSimulator = new PersistentSimulator(simRoot);
    const inspect = recoveredSimulator.inspect.bind(recoveredSimulator);
    let inspections = 0;
    recoveredSimulator.inspect = async (plan) => {
      inspections++;
      return inspect(plan);
    };
    await createOperationWorker({
      storage,
      execution: recoveredSimulator,
      installationId: "test-installation",
      now: () => clock,
    }).reconcile();
    expect(inspections).toBeGreaterThan(0);
  });

  it("review: an operator can retry exhausted cleanup with an audited reason", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "review-explicit-retry",
      request(),
    );
    const allocation = await service.reserveNext();
    const provision = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simulatorPath = join(dir, "sim-explicit-retry");
    let clock = now;
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simulatorPath),
      installationId: "test-installation",
      now: () => clock,
    }).run(provision?.id ?? "");
    await service.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    const failing = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simulatorPath, "delete_failure"),
      installationId: "test-installation",
      now: () => clock,
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      await failing.run(cleanup?.id ?? "");
      clock += 300_001;
    }
    const recovered = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simulatorPath),
      installationId: "test-installation",
      now: () => clock,
    });
    await recovered.retryFailedOperation(
      cleanup?.id ?? "",
      "Delete failure was resolved by the operator",
    );
    expect(await recovered.reconcile()).toBe(1);
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "released" });
    expect(
      await storage.get(
        "SELECT event_type,payload_json FROM events WHERE aggregate_id=? AND event_type='operation.retry_requested'",
        [ticket.ticketId],
      ),
    ).toMatchObject({
      event_type: "operation.retry_requested",
      payload_json: expect.stringContaining(
        "Delete failure was resolved by the operator",
      ),
    });
  });

  it("review: an actual delayed create cannot recreate resources after cancellation and cleanup", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "review-delayed-create",
      request(),
    );
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simulator = new PersistentSimulator(join(dir, "sim-delayed-create"));
    const create = simulator.create.bind(simulator);
    let unblock!: () => void;
    let signalEntered!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    simulator.create = async (plan, journal) => {
      signalEntered();
      await gate;
      return create(plan, journal);
    };
    let clock = now;
    const worker = createOperationWorker({
      storage,
      execution: simulator,
      installationId: "test-installation",
      now: () => clock,
    });
    const original = worker.run(operation?.id ?? "").catch(() => false);
    try {
      await entered;
      await service.cancel(
        ticket.ticketId,
        "10000000-0000-4000-8000-000000000001",
      );
      clock += 31_000;
      const cleanup = await storage.get<{ id: string }>(
        "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
        [allocation?.allocationId],
      );
      await worker.run(cleanup?.id ?? "");
      expect(
        await storage.get("SELECT phase FROM tickets WHERE id=?", [
          ticket.ticketId,
        ]),
      ).toMatchObject({ phase: "released" });
    } finally {
      unblock();
    }
    await original;
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "released" });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM managed_resources WHERE allocation_id=? AND observed_state='present'",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ n: 0n });
    const externalFiles = await readdir(
      join(dir, "sim-delayed-create", "resources"),
      { recursive: true },
    );
    expect(
      externalFiles.filter(
        (file) => file.endsWith(".json") && !file.endsWith("revoked.json"),
      ),
    ).toHaveLength(0);
  });

  it("review: simulator never executes a node explicitly assigned to a real backend", async () => {
    const { service, storage, dir, now } = await fixture();
    await configureFixtureEngineStorage(
      storage,
      "80000000-0000-4000-8000-000000000001",
      "/var/lib/docker",
    );
    await storage.run(
      "UPDATE nodes SET config_json=json_object('executionMode','docker'),version=version+1",
    );
    await storage.run(
      "UPDATE image_artifacts SET requirements_json=?,access_recipe_json=?",
      [
        JSON.stringify({
          bootstrap: {
            mechanism: "hitchlet-node-ssh-v1",
            contractVersion: "1",
            identityReset: true,
          },
        }),
        JSON.stringify({
          accessProtocols: ["ssh"],
          ports: [22],
          account: "workspace",
          discovery: "docker-published-port",
          readiness: "ssh-public-key-authenticated-fingerprint",
        }),
      ],
    );
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "review-real-node",
      request(),
    );
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(join(dir, "sim-real-node")),
      installationId: "test-installation",
      now: () => now,
    }).run(operation?.id ?? "");
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).not.toMatchObject({ phase: "ready" });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM managed_resources WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ n: 0n });
  });

  it("review: simulator does not execute a node with no explicit execution mode", async () => {
    const { service, storage, dir, now } = await fixture();
    await configureFixtureEngineStorage(
      storage,
      "80000000-0000-4000-8000-000000000001",
      "/var/lib/docker",
    );
    await storage.run("UPDATE nodes SET config_json='{}',version=version+1");
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "review-unconfigured-node",
      request(),
    );
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const intent = await storage.get<{ intent_json: string }>(
      "SELECT intent_json FROM operations WHERE id=?",
      [operation?.id],
    );
    expect(intent?.intent_json).toContain('"executionMode":"unconfigured"');
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(join(dir, "sim-unconfigured-node")),
      installationId: "test-installation",
      now: () => now,
    }).run(operation?.id ?? "");
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).not.toMatchObject({ phase: "ready" });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM managed_resources WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ n: 0n });
  });

  it("review: provider receives the full frozen resource contract, including required enforcement", async () => {
    const { service, storage, dir, now } = await fixture();
    await storage.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.scratchHardLimit','verified'),version=version+1",
    );
    const base = request();
    await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "review-provider-resources",
      {
        ...base,
        resources: {
          ...base.resources,
          scratchMiB: 1024,
          scratchEnforcement: "required",
        },
      },
    );
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simulator = new PersistentSimulator(join(dir, "sim-full-contract"));
    const create = simulator.create.bind(simulator);
    let resources: unknown;
    simulator.create = async (plan, journal) => {
      resources = plan.resources;
      return create(plan, journal);
    };
    await createOperationWorker({
      storage,
      execution: simulator,
      installationId: "test-installation",
      now: () => now,
    }).run(operation?.id ?? "");
    expect(resources).toMatchObject({
      scratchEnforcement: "required",
      isolation: "shared_kernel",
      request: { ...base.resources, scratchMiB: 1024 },
      limit: { ...base.resources, scratchMiB: 1024 },
    });
  });

  it("reserves with an operation intent, recovers ready state, then cleans up before releasing capacity", async () => {
    const { service, storage, dir, now } = await fixture();
    const owner = "10000000-0000-4000-8000-000000000001";
    const ticket = await service.acquire(owner, "sim-lifecycle", request());
    const queries = createTicketQueries(storage);
    const environmentQueries = new EnvironmentQueries(
      new SQLiteEnvironmentReadStore(storage),
    );
    expect(
      (await queries.get(owner, ticket.ticketId))?.environmentId,
    ).toBeNull();
    const allocation = await service.reserveNext();
    if (!allocation) throw new Error("Expected the reservation");
    expect((await queries.get(owner, ticket.ticketId))?.environmentId).toBe(
      allocation.allocationId,
    );
    expect(
      await environmentQueries.environment(
        owner,
        false,
        allocation.allocationId,
      ),
    ).toBeNull();
    expect(await environmentQueries.environments(owner, false, {})).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(
      await environmentQueries.environment(null, true, allocation.allocationId),
    ).toMatchObject({
      id: allocation.allocationId,
      ticketId: ticket.ticketId,
      ticketPhase: "reserved",
      kind: "tenant",
      parentEnvironmentId: null,
      lifecycle: {
        phase: "preparing",
        availability: "not_ready",
        returnProgress: "not_requested",
      },
    });
    const other = "10000000-0000-4000-8000-000000000002";
    expect(
      await environmentQueries.environment(
        other,
        false,
        allocation.allocationId,
      ),
    ).toBeNull();
    expect(await environmentQueries.environments(other, false, {})).toEqual({
      items: [],
      nextCursor: null,
    });
    const operation = await storage.get<{
      id: string;
      kind: string;
      state: string;
    }>("SELECT id,kind,state FROM operations WHERE allocation_id=?", [
      allocation?.allocationId,
    ]);
    expect(operation).toMatchObject({
      kind: "allocation.provision",
      state: "planned",
    });
    const simDir = join(dir, "simulator-external");
    const first = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now,
    });
    expect(await first.run(operation?.id ?? "")).toBe(true);
    const opAfterRun = await storage.get(
      "SELECT state,result_json FROM operations WHERE id=?",
      [operation?.id],
    );
    expect(opAfterRun).toMatchObject({ state: "succeeded" });
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "ready" });
    expect(
      await environmentQueries.environment(
        owner,
        false,
        allocation.allocationId,
      ),
    ).toBeNull();
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "committed" });

    await storage.close();
    const recovered = await openStorage(dir);
    opened.push(recovered);
    const restartWorker = createOperationWorker({
      storage: recovered,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now + 1,
    });
    expect(await restartWorker.reconcile()).toBe(0);
    const restartedService = createTicketService({
      storage: recovered,
      now: () => now + 1,
    });
    await restartedService.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await recovered.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    expect(cleanup?.id).toBeTruthy();
    expect(await restartWorker.run(cleanup?.id ?? "")).toBe(true);
    expect(
      await recovered.get(
        "SELECT phase,cleanup_status FROM tickets WHERE id=?",
        [ticket.ticketId],
      ),
    ).toMatchObject({ phase: "released", cleanup_status: "complete" });
    expect(
      await recovered.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "released" });
    const historicalQueries = createTicketQueries(recovered);
    expect(
      (await historicalQueries.get(owner, ticket.ticketId))?.environmentId,
    ).toBe(allocation.allocationId);
    expect(
      await new EnvironmentQueries(
        new SQLiteEnvironmentReadStore(recovered),
      ).environment(owner, false, allocation.allocationId),
    ).toMatchObject({
      id: allocation.allocationId,
      ticketId: ticket.ticketId,
      ticketPhase: "released",
      observedState: "absent",
      cleanupStatus: "complete",
      lifecycle: {
        phase: "released",
        availability: "unavailable",
        returnProgress: "complete",
      },
    });
  });

  it("reconciles a partial external create after controller and simulator reconstruction", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "sim-partial",
      request(),
    );
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simDir = join(dir, "simulator-external");
    const interrupted = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir, "create_after_first_object"),
      installationId: "test-installation",
      now: () => now,
    });
    await interrupted.run(operation?.id ?? "");
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "provisioning" });
    await storage.close();
    const recovered = await openStorage(dir);
    opened.push(recovered);
    const worker = createOperationWorker({
      storage: recovered,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now + 2_000,
    });
    expect(await worker.reconcile()).toBe(1);
    expect(
      await recovered.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "ready" });
    expect(
      await recovered.get(
        "SELECT count(*) AS n FROM managed_resources WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ n: 3n });
  });

  it("recognizes a completed create when its response is lost and the controller restarts", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "sim-response-lost",
      request(),
    );
    const allocation = await service.reserveNext();
    const op = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simDir = join(dir, "simulator-external");
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir, "create_response_lost"),
      installationId: "test-installation",
      now: () => now,
    }).run(op?.id ?? "");
    expect(
      await storage.get("SELECT state FROM operations WHERE id=?", [op?.id]),
    ).toMatchObject({ state: "unknown" });
    const stale = await storage.get<{ version: bigint }>(
      "SELECT version FROM operations WHERE id=?",
      [op?.id],
    );
    await storage.run(
      "UPDATE operations SET state='running',owner_token='stale-worker',locked_until_ms=?,version=version+1 WHERE id=?",
      [now - 1, op?.id],
    );
    await storage.close();
    const recovered = await openStorage(dir);
    opened.push(recovered);
    const worker = createOperationWorker({
      storage: recovered,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now + 2_000,
    });
    expect(await worker.reconcile()).toBe(1);
    expect(
      await recovered.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "ready" });
    expect(
      await recovered.get(
        "SELECT count(*) AS n FROM managed_resources WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ n: 3n });
    await expect(
      recovered.batchTransaction([
        {
          kind: "run",
          sql: "UPDATE operations SET state='succeeded' WHERE id=? AND owner_token='stale-worker' AND version=?",
          params: [op?.id, stale?.version],
          expectChanges: 1,
        },
      ]),
    ).rejects.toThrow(/Compare-and-swap/);
  });

  it("reconciles an external object written before its SQLite resource receipt", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "sim-resource-receipt-lost",
      request(),
    );
    const allocation = await service.reserveNext();
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simDir = join(dir, "simulator-receipt-lost");
    const interrupted = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir, "create_receipt_lost"),
      installationId: "test-installation",
      now: () => now,
    });
    await interrupted.run(operation?.id ?? "");
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM managed_resources WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ n: 0n });
    await storage.close();
    const recovered = await openStorage(dir);
    opened.push(recovered);
    const worker = createOperationWorker({
      storage: recovered,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now + 2_000,
    });
    expect(await worker.reconcile()).toBe(1);
    expect(
      await recovered.get(
        "SELECT count(*) AS n FROM managed_resources WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ n: 3n });
    expect(
      await recovered.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "ready" });
  });

  it("fences a started create with no objects before cleanup can release its claim", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "sim-before-create",
      request(),
    );
    const allocation = await service.reserveNext();
    const op = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simDir = join(dir, "simulator-external");
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir, "create_before_first_object"),
      installationId: "test-installation",
      now: () => now,
    }).run(op?.id ?? "");
    expect(
      await storage.get("SELECT state FROM operations WHERE id=?", [op?.id]),
    ).toMatchObject({ state: "unknown" });
    await storage.close();
    const recovered = await openStorage(dir);
    opened.push(recovered);
    const restarted = createTicketService({
      storage: recovered,
      now: () => now + 2_000,
    });
    await restarted.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await recovered.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    await createOperationWorker({
      storage: recovered,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now + 2_000,
    }).run(cleanup?.id ?? "");
    expect(
      await recovered.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "released" });
    expect(
      await recovered.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "released" });
  });

  it("cancellation after a partial create fences late readiness and removes only its allocation", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "sim-cancel-partial",
      request(),
    );
    const allocation = await service.reserveNext();
    const op = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simDir = join(dir, "simulator-external");
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir, "create_after_first_object"),
      installationId: "test-installation",
      now: () => now,
    }).run(op?.id ?? "");
    await service.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    const worker = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now + 2_000,
    });
    await worker.run(cleanup?.id ?? "");
    expect(
      await storage.get(
        "SELECT phase,terminal_reason FROM tickets WHERE id=?",
        [ticket.ticketId],
      ),
    ).toMatchObject({ phase: "released", terminal_reason: "consumer_cancel" });
    expect(
      await storage.get(
        "SELECT count(*) AS n FROM managed_resources WHERE allocation_id=? AND observed_state='present'",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ n: 0n });
  });

  it("keeps capacity occupied when the final cleanup transaction fails, then resumes", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "sim-cleanup-db-failure",
      request(),
    );
    const allocation = await service.reserveNext();
    const provision = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simDir = join(dir, "simulator-external");
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now,
    }).run(provision?.id ?? "");
    await service.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    await storage.run(
      "CREATE TRIGGER block_ticket_release BEFORE UPDATE OF phase ON tickets WHEN NEW.phase='released' BEGIN SELECT RAISE(ABORT,'blocked release'); END",
    );
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now,
    }).run(cleanup?.id ?? "");
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "releasing" });
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "committed" });
    await storage.run("DROP TRIGGER block_ticket_release");
    const recovered = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now + 2_000,
    });
    expect(await recovered.reconcile()).toBe(1);
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "released" });
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "released" });
  });

  it("keeps capacity occupied when runtime identity or inventory completeness is unknown", async () => {
    for (const fault of ["wrong_runtime", "incomplete_inventory"] as const) {
      const { service, storage, dir, now } = await fixture();
      const ticket = await service.acquire(
        "10000000-0000-4000-8000-000000000001",
        `unknown-${fault}`,
        request(),
      );
      const allocation = await service.reserveNext();
      const op = await storage.get<{ id: string }>(
        "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
        [allocation?.allocationId],
      );
      await createOperationWorker({
        storage,
        execution: new PersistentSimulator(
          join(dir, "simulator-external"),
          fault,
        ),
        installationId: "test-installation",
        now: () => now,
      }).run(op?.id ?? "");
      expect(
        await storage.get("SELECT phase FROM tickets WHERE id=?", [
          ticket.ticketId,
        ]),
      ).toMatchObject({ phase: "provisioning" });
      expect(
        await storage.get(
          "SELECT state FROM capacity_claims WHERE allocation_id=?",
          [allocation?.allocationId],
        ),
      ).toMatchObject({ state: "reserved" });
      expect(
        await storage.get("SELECT state FROM operations WHERE id=?", [op?.id]),
      ).toMatchObject({ state: "unknown" });
    }
  });

  it("keeps a failed deletion occupied and resumes cleanup after restart", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "delete-retry",
      request(),
    );
    const allocation = await service.reserveNext();
    const create = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const simDir = join(dir, "simulator-external");
    const worker = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now,
    });
    await worker.run(create?.id ?? "");
    await service.cancel(
      ticket.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir, "delete_failure"),
      installationId: "test-installation",
      now: () => now,
    }).run(cleanup?.id ?? "");
    expect(
      await storage.get("SELECT phase,cleanup_status FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "releasing", cleanup_status: "blocked" });
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "committed" });
    const recovered = createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now + 2_000,
    });
    expect(await recovered.reconcile()).toBe(1);
    expect(
      await storage.get("SELECT phase,cleanup_status FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "released", cleanup_status: "complete" });
  });

  it("treats a provisioning deadline equal to now as expired and never ready", async () => {
    const { service, storage, dir, now } = await fixture();
    const ticket = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "deadline-equality",
      { ...request(), lease: { provisioningTimeoutSeconds: 1200 } },
    );
    const allocation = await service.reserveNext();
    const op = await storage.get<{ id: string; deadline_ms: bigint }>(
      "SELECT id,deadline_ms FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation?.allocationId],
    );
    const deadline = await storage.get<{ provision_deadline_ms: bigint }>(
      "SELECT provision_deadline_ms FROM tickets WHERE id=?",
      [ticket.ticketId],
    );
    const atDeadline = Number(deadline?.provision_deadline_ms);
    const worker = createOperationWorker({
      storage,
      execution: new PersistentSimulator(join(dir, "simulator-external")),
      installationId: "test-installation",
      now: () => atDeadline,
    });
    expect(atDeadline).toBe(Number(op?.deadline_ms));
    expect(await worker.expireDue()).toBe(1);
    expect(
      await storage.get(
        "SELECT phase,terminal_reason FROM tickets WHERE id=?",
        [ticket.ticketId],
      ),
    ).toMatchObject({
      phase: "releasing",
      terminal_reason: "provision_timeout",
    });
    const cleanup = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    await worker.run(cleanup?.id ?? "");
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "released" });
  });

  it("releases only its own ticket and detaches a simulated NAS reference without destroying the external reference", async () => {
    const { service, storage, dir, now } = await fixture();
    await storage.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.verifiedStorageProfileRevisionIds',json_array('b0000000-0000-4000-8000-000000000002')),version=version+1",
    );
    const first = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "ref-one",
      {
        ...request(),
        storage: [
          {
            storageProfileId: "b0000000-0000-4000-8000-000000000001",
            authorizedSubpath: "project-a",
            mountPath: "/data",
            mode: "read_write",
          },
        ],
      },
    );
    const firstAllocation = await service.reserveNext();
    expect(firstAllocation?.ticketId).toBe(first.ticketId);
    const second = await service.acquire(
      "10000000-0000-4000-8000-000000000001",
      "ref-two",
      request(),
    );
    const secondAllocation = await service.reserveNext();
    expect(secondAllocation?.ticketId).toBe(second.ticketId);
    const simDir = join(dir, "simulator-external");
    for (const allocation of [firstAllocation, secondAllocation]) {
      const op = await storage.get<{ id: string }>(
        "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
        [allocation?.allocationId],
      );
      await createOperationWorker({
        storage,
        execution: new PersistentSimulator(simDir),
        installationId: "test-installation",
        now: () => now,
      }).run(op?.id ?? "");
    }
    const reference = await storage.get<{ id: string }>(
      "SELECT id FROM managed_resources WHERE allocation_id=? AND ownership='reference'",
      [firstAllocation?.allocationId],
    );
    expect(reference?.id).toBeTruthy();
    await service.cancel(
      first.ticketId,
      "10000000-0000-4000-8000-000000000001",
    );
    const cleanup = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [firstAllocation?.allocationId],
    );
    await createOperationWorker({
      storage,
      execution: new PersistentSimulator(simDir),
      installationId: "test-installation",
      now: () => now,
    }).run(cleanup?.id ?? "");
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        first.ticketId,
      ]),
    ).toMatchObject({ phase: "released" });
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        second.ticketId,
      ]),
    ).toMatchObject({ phase: "ready" });
    expect(
      await storage.get(
        "SELECT ownership,cleanup_policy,observed_state FROM managed_resources WHERE id=?",
        [reference?.id],
      ),
    ).toMatchObject({
      ownership: "reference",
      cleanup_policy: "keep",
      observed_state: "absent",
    });
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [secondAllocation?.allocationId],
      ),
    ).toMatchObject({ state: "committed" });
  });
});

describe("Tart VM ticket ledger integration", () => {
  const tartModes = it.each([
    "isolated",
    "trusted_nat",
    "linux project",
    "missing project service",
    "missing project membership",
    "missing receipt before SSH",
  ] as const);
  tartModes("Tart lifecycle: %s", async (scenario) => {
    const unavailable = scenario === "missing project service";
    const missingMember = scenario === "missing project membership";
    const lostReceipt = scenario === "missing receipt before SSH";
    const project = scenario !== "isolated" && scenario !== "trusted_nat";
    const networkMode = project ? "trusted_nat" : scenario;
    const guestOs = project ? "linux" : "macos";
    const { sourceService, storage, dir, now } = await fixture(
      networkMode === "isolated" ? "isolated" : undefined,
      Date.now(),
    );
    const consumerId = "10000000-0000-4000-8000-000000000001";
    const installId = "tart-test-installation";
    const nodeId = "40000000-0000-4000-8000-000000000002";
    const runtimeId = "80000000-0000-4000-8000-000000000009";
    const connectionId = "80000000-0000-4000-8000-00000000000a";
    const revisionId = "80000000-0000-4000-8000-00000000000b";
    const networkRevisionId = "30000000-0000-4000-8000-000000000002";
    const api = new EndpointApi();
    const store = new SQLiteManagedNetworks(storage);
    const gateway = new NetBirdNetworkGateway(
      {
        gatewayId: randomUUID(),
        managementOrigin: "https://fixture.invalid",
        tokenFile: "unused",
        routingPeerId: "unused",
        consumers: { [consumerId]: "test" },
        nodes: {},
        tartLinuxEndpoints: { [nodeId]: "https://guest.invalid" },
      },
      async () => "test",
      store.claimEffect.bind(store),
      api.fetch,
    );
    const managedNetworks = new ManagedNetworks(store, gateway);
    const service = project
      ? createSourceTicketService({ storage, managedNetworks, now: () => now })
      : sourceService;
    await storage.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
        params: [installId, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO machines(id,name,usage_mode,host_os,architecture,admission,observed_power,labels_json,created_at_ms,updated_at_ms) VALUES('50000000-0000-4000-8000-000000000002','synthetic Tart host','dedicated','macos','arm64','enabled','on','{}',?,?)",
        params: [now, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,created_at_ms,updated_at_ms) VALUES('90000000-0000-4000-8000-000000000002','50000000-0000-4000-8000-000000000002',8000,16384,10000,1000,1024,1000,?,?)",
        params: [now, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,'tart','tart_host','80000000-0000-4000-8000-00000000000f',?)",
        params: [runtimeId, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,'tart',?,?,?)",
        params: [connectionId, runtimeId, now, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,'synthetic://test','test-host',?,?,?,?)",
        params: [
          revisionId,
          connectionId,
          runtimeId,
          now,
          JSON.stringify({ testFixture: true }),
          now,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
        params: [revisionId, connectionId],
      },
      {
        kind: "run",
        sql: "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,config_json,observed_at_ms,created_at_ms,updated_at_ms) VALUES(?,'50000000-0000-4000-8000-000000000002','synthetic Tart node','tart',?,?,'90000000-0000-4000-8000-000000000002','enabled','healthy',?,?, ?,?,?)",
        params: [
          nodeId,
          connectionId,
          runtimeId,
          JSON.stringify({
            observedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 600_000).toISOString(),
            providerVersion: "synthetic fixture only",
            admissionMode: "constant_online_manual_inventory",
            resourceKinds: ["vm"],
            guestOs: [guestOs],
            architectures: ["arm64"],
            cpuHardLimit: "verified",
            memoryHardLimit: "verified",
            scratchHardLimit: "verified",
            offlineLeaseEnforcement: "unsupported",
            networkMode,
            networkPolicyEnforcement:
              networkMode === "trusted_nat" ? "unsupported" : "verified",
            supportedAccess: ["ssh"],
            verifiedNetworkProfileRevisionIds:
              networkMode === "trusted_nat" ? [] : [networkRevisionId],
            verifiedStorageProfileRevisionIds: [],
            accelerators: [],
            reportId: "synthetic-test-only",
          }),
          JSON.stringify({
            executionMode: "tart",
            runtimeProfile: {
              runtimeAgent: {
                id: "80000000-0000-4000-8000-00000000000c",
                baseUrl: "https://runtime-agent.test.invalid",
                tokenSecretRef: `secret:${"1".repeat(32)}`,
                caSecretRef: `secret:${"2".repeat(32)}`,
                clientCertSecretRef: `secret:${"3".repeat(32)}`,
                clientKeySecretRef: `secret:${"4".repeat(32)}`,
              },
              managementDenyRevisionId: "80000000-0000-4000-8000-00000000000d",
              managementDenyRules: [],
            },
          }),
          now,
          now,
          now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms) VALUES('a0000000-0000-4000-8000-000000000011','20000000-0000-4000-8000-000000000003','tart','vm','arm64',?,'synthetic-vm-template','sha256:synthetic-vm',1000,1024,0,?,?,?)",
        params: [
          guestOs,
          JSON.stringify({
            bootstrap: {
              mechanism: "tart-guest-bootstrap-v1",
              contractVersion: "1",
              identityReset: true,
            },
          }),
          JSON.stringify({
            accessProtocols: ["ssh"],
            ports: [22],
            account: "hitchlet",
            discovery: "guest_ipv4",
            readiness: "authenticated_ssh",
          }),
          now,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE consumers SET authorization_json=json_set(authorization_json,'$.nodeIds',json_array(?, '40000000-0000-4000-8000-000000000001')) WHERE id=?",
        params: [nodeId, consumerId],
      },
    ]);

    // One public image version offers two distinct environment implementations.
    // All execution below is controlled fixture/Simulator work, not a real VM.
    await storage.run(`INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms)
      SELECT 'a0000000-0000-4000-8000-000000000012','20000000-0000-4000-8000-000000000003',backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms
      FROM image_artifacts WHERE id='a0000000-0000-4000-8000-000000000001'`);

    let clock = now;
    await configureFixtureEngineStorage(
      storage,
      runtimeId,
      "/fixture/tart/vms",
    );
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    expect(
      await service.preview(consumerId, {
        image: { versionId: "20000000-0000-4000-8000-000000000003" },
        kind: "vm",
        allowedProviders: ["tart"],
        allowedArchitectures: ["arm64"],
        resources: {
          cpuMillis: 1500,
          memoryMiB: 2048,
          scratchMiB: 0,
          isolation: "virtual_machine",
        },
        networkProfileId: "30000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({
      availability: "unsupported",
      reasons: expect.arrayContaining(["tart_contract_unsupported"]),
    });
    const vmRequest = {
      image: { versionId: "20000000-0000-4000-8000-000000000003" },
      kind: "vm" as const,
      guestOs,
      ...(project && {
        network: {
          mode: "new" as const,
          name: "VM project",
          lifetime: "while_in_use" as const,
        },
      }),
      resources: {
        cpuMillis: 2000,
        memoryMiB: 2048,
        scratchMiB: 0,
        isolation: "virtual_machine" as const,
      },
      networkProfileId: "30000000-0000-4000-8000-000000000001",
      lease: { requestedSeconds: 900 },
    };
    const ticket = await service.acquire(
      consumerId,
      "tart-vm-lifecycle",
      vmRequest,
    );
    const projected = await createTicketQueries(storage, () => now).get(
      consumerId,
      ticket.ticketId,
    );
    expect(projected?.networkMode).toBe(
      networkMode === "trusted_nat" ? "trusted_nat" : "isolated_vm",
    );
    const allocation = await service.reserveNext();
    expect(allocation).toMatchObject({ ticketId: ticket.ticketId, nodeId });
    if (!allocation) throw new Error("missing Tart allocation");
    const operation = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocation.allocationId],
    );
    if (!operation) throw new Error("missing Tart operation");
    const secretKeyPath = join(dir, "test-master.key");
    await writeFile(secretKeyPath, Buffer.alloc(32, 23), { mode: 0o600 });
    const secrets = await LocalSecretStore.open(dir, secretKeyPath);
    const { publicKey: hostPublicKey, fingerprint: hostKeyFingerprint } =
      createEd25519Fixture();
    const hash = (value: unknown) =>
      createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const vmNameFor = (identity: TartAllocationIdentity) => {
      const ownerTuple = [
        identity.installationId,
        identity.runtimeIdentityId,
        identity.connectionRevisionId,
        identity.allocationId,
        identity.generation,
        identity.purpose,
      ];
      return `hitchlet-${createHash("sha256").update(JSON.stringify(ownerTuple)).digest("hex").slice(0, 32)}`;
    };
    let observation: TartInspection | undefined;
    let savedBootstrap: TartGuestBootstrapRequest | undefined;
    let savedNetwork: TartNetworkPlan | undefined;
    let networkCleanupReceipt: TartNetworkCleanupReceipt | undefined;
    let cloneCount = 0;
    let guestChecks = 0;
    let loseFirstReconcileResponse = true;
    let cleanupInventoryUnknown = false;
    let cleanupStopUnverified = false;
    let auditInventoryUnknown = false;
    const runtime = {
      async inspect(identity: TartAllocationIdentity): Promise<TartInspection> {
        if (auditInventoryUnknown)
          return {
            presence: "unknown",
            identity,
            reason: "synthetic audit inventory unavailable",
          };
        if (cleanupInventoryUnknown)
          return {
            presence: "unknown",
            identity,
            reason: "synthetic cleanup inventory unavailable",
          };
        if (observation?.presence === "present")
          observation = {
            ...observation,
            network: {
              ...observation.network,
              observedAt: new Date(clock).toISOString(),
            },
          };
        if (
          lostReceipt &&
          observation?.presence === "present" &&
          observation.projectEndpoint
        ) {
          const { projectEndpoint: _lost, ...vm } = observation;
          return structuredClone(vm);
        }
        return structuredClone(
          observation ?? {
            presence: "absent",
            identity,
            inventoryCompleteness: "complete",
          },
        );
      },
      async reconcile(request: TartReconcileRequest): Promise<TartInspection> {
        expect(request.bootstrap).toBeUndefined();
        savedNetwork = request.network;
        if (!observation || observation.presence === "absent") cloneCount++;
        observation = {
          presence: "present",
          identity: request.identity,
          vmName: vmNameFor(request.identity),
          state: "running",
          resources: request.resources,
          bootstrapStatus: savedBootstrap ? "pending" : "not_requested",
          network: tartNetworkObservation(
            request.identity,
            request.network,
            vmNameFor(request.identity),
            clock,
          ),
          ...(networkCleanupReceipt ? { networkCleanupReceipt } : {}),
          ipAddress: "192.0.2.44",
        };
        if (loseFirstReconcileResponse) {
          loseFirstReconcileResponse = false;
          throw new Error(
            "synthetic Tart reconcile response lost after VM creation",
          );
        }
        return structuredClone(observation);
      },
      async projectNetwork(
        identity: TartAllocationIdentity,
        r: TartProjectRequest,
      ): Promise<TartInspection> {
        if (
          !project ||
          observation?.presence !== "present" ||
          observation.vmName !== vmNameFor(identity)
        )
          throw Error("wrong guest");
        const proof = {
          address: "100.90.0.1",
          publicKey: "test-public-key",
          fqdn: r.hostname + "-0-1.netbird.selfhosted",
        };
        if (!guestChecks++) {
          expect(r.setupKey).toBe("ephemeral-only");
          const key = api.rows["setup-keys"]![0]!;
          key.used_times = 1;
          api.rows.peers!.push({
            id: "guest",
            name: r.hostname,
            ip: proof.address,
            dns_label: proof.fqdn,
            connected: true,
            groups: [{ id: (key.auto_groups as string[])[0] }],
          });
        } else expect(r.setupKey).toBeUndefined();
        observation = {
          ...observation,
          projectEndpoint: { origin: r.origin, hostname: r.hostname, proof },
        };
        return structuredClone(observation);
      },
      async bootstrapApply(
        identity: TartAllocationIdentity,
        request: TartGuestBootstrapRequest,
      ): Promise<TartInspection> {
        if (savedBootstrap) expect(request).toEqual(savedBootstrap);
        else savedBootstrap = request;
        const receipt: TartGuestBootstrapReceipt = {
          status: "applied",
          identity,
          nonce: request.nonce,
          account: request.account,
          clientPublicKeyFingerprint: request.clientPublicKeyFingerprint,
          hostPublicKey,
          hostKeyFingerprint,
          networkEvidenceReference: request.networkEvidence.reference,
          networkEvidenceExpiresAt: request.networkEvidence.expiresAt,
          observedAt: new Date(clock).toISOString(),
        };
        if (!savedNetwork) throw new Error("network plan missing");
        observation = {
          presence: "present",
          identity,
          vmName: vmNameFor(identity),
          state: "running",
          resources: { cpus: 2, memoryMiB: 2048 },
          bootstrapStatus: "applied",
          network: tartNetworkObservation(
            identity,
            savedNetwork,
            vmNameFor(identity),
            clock,
          ),
          bootstrapReceipt: receipt,
          ...(observation?.presence === "present" &&
            observation.projectEndpoint && {
              projectEndpoint: observation.projectEndpoint,
            }),
          ipAddress: "192.0.2.44",
        };
        return structuredClone(observation);
      },
      async revokeNetwork(
        identity: TartAllocationIdentity,
        network: TartNetworkPlan,
      ): Promise<TartInspection> {
        if (cleanupInventoryUnknown)
          return {
            presence: "unknown",
            identity,
            reason: "synthetic network removal outcome unknown",
          };
        if (network.contractHash !== savedNetwork?.contractHash)
          throw new Error("synthetic network plan mismatch");
        networkCleanupReceipt =
          networkMode === "trusted_nat"
            ? undefined
            : tartNetworkCleanupReceipt(
                identity,
                network,
                vmNameFor(identity),
                clock,
              );
        if (observation?.presence === "present")
          observation = {
            ...observation,
            ...(networkMode === "trusted_nat"
              ? {
                  state: cleanupStopUnverified
                    ? ("running" as const)
                    : ("stopped" as const),
                }
              : {}),
            identity,
            network: {
              backend: "softnet",
              status: "unknown",
              identity,
              revisionId: network.revisionId,
              contractHash: network.contractHash,
              reason: "synthetic_control_closed",
              observedAt: new Date(clock).toISOString(),
            },
            ...(networkCleanupReceipt ? { networkCleanupReceipt } : {}),
          };
        return structuredClone(
          observation ?? {
            presence: "absent",
            identity,
            inventoryCompleteness: "complete",
            ...(networkCleanupReceipt ? { networkCleanupReceipt } : {}),
          },
        );
      },
      async destroy(identity: TartAllocationIdentity): Promise<TartInspection> {
        if (cleanupInventoryUnknown)
          return {
            presence: "unknown",
            identity,
            reason: "synthetic deletion outcome unknown",
          };
        observation = {
          presence: "absent",
          identity,
          inventoryCompleteness: "complete",
          ...(networkCleanupReceipt ? { networkCleanupReceipt } : {}),
        };
        return structuredClone(observation);
      },
    };
    let wrongNativeNamespace = false;
    let cleanupAuthorizationChecksPassed = false;
    let cleanupActionOwnerCheckPassed = false;
    let cleanupActionCount = 0;
    const cleanupTransport: RuntimeAgentJsonTransport = {
      async exchangeJson(path, payload) {
        const request = payload as {
          requestNonce: string;
          installationId: string;
          runtimeIdentityId: string;
          action?: {
            kind: string;
            identity?: TartAllocationIdentity;
            network?: TartNetworkPlan;
          };
        };
        if (path === "/v1/tart/facts")
          return {
            requestNonce: request.requestNonce,
            installationId: request.installationId,
            runtimeIdentityId: request.runtimeIdentityId,
            facts: {
              nativeRuntimeNamespaceId: wrongNativeNamespace
                ? "80000000-0000-4000-8000-000000000010"
                : "80000000-0000-4000-8000-00000000000f",
              tartVersion: "2.41.1",
              hostOS: "macos",
              hostArch: "arm64",
              hostCpuCount: 8,
              hostMemoryBytes: 16 * 1024 * 1024 * 1024,
              templates: [],
            },
          };
        if (path !== "/v1/tart/actions" || !request.action?.identity)
          throw new Error("unexpected synthetic Runtime Agent request");
        cleanupActionCount += 1;
        let result: TartInspection;
        switch (request.action.kind) {
          case "inspect":
            result = await runtime.inspect(request.action.identity);
            break;
          case "network.revoke":
            if (!request.action.network)
              throw new Error("network plan missing from cleanup action");
            result = await runtime.revokeNetwork(
              request.action.identity,
              request.action.network,
            );
            break;
          case "destroy":
            result = await runtime.destroy(request.action.identity);
            break;
          default:
            throw new Error("cleanup transport exposed a non-cleanup action");
        }
        return {
          requestNonce: request.requestNonce,
          installationId: request.installationId,
          runtimeIdentityId: request.runtimeIdentityId,
          result,
        };
      },
    };
    if (missingMember) vi.spyOn(store, "member").mockResolvedValue(undefined);
    const { projectNetwork: _enroll, ...basicRuntime } = runtime;
    const composition = createTartExecutionComposition({
      storage,
      ...(project && { managedNetworks }),
      secrets,
      installationId: installId,
      controllerEpoch: 1,
      enabledExecutionMode: ["simulator", "tart"],
      otherExecutionProviders: {
        simulator: new PersistentSimulator(join(dir, "mixed-container")),
      },
      now: () => clock,
      resolveRuntime: async (plan) => ({
        runtimeIdentityId: plan.identity.runtimeIdentityId,
        connectionRevisionId: plan.identity.connectionRevisionId,
        artifactDigest: plan.artifact.digest,
        template: {
          source: "local",
          name: plan.artifact.ref,
          guestOS: project ? "linux" : "darwin",
          guestArch: "arm64",
          configSha256: "a".repeat(64),
        },
        runtime: unavailable ? basicRuntime : runtime,
      }),
      resolveCleanupRuntime: async (plan, authorization) => {
        if (!cleanupAuthorizationChecksPassed) {
          for (const badAuthorization of [
            { ...authorization, ownerToken: "wrong-owner-token" },
            {
              ...authorization,
              operationVersion: authorization.operationVersion + 1,
            },
            {
              ...authorization,
              cleanupOperationId: "80000000-0000-4000-8000-0000000000ff",
            },
          ])
            await expect(
              resolveTartCleanupRuntime(
                new SQLiteRuntimeBindings(storage),
                secrets,
                plan,
                badAuthorization,
                1,
                clock,
                cleanupTransport,
              ),
            ).rejects.toThrow(
              "Exact Tart cleanup operation or current revision is unavailable",
            );
          for (const wrongIdentity of [
            {
              ...plan.identity,
              runtimeIdentityId: "80000000-0000-4000-8000-0000000000ff",
            },
            {
              ...plan.identity,
              connectionRevisionId: "80000000-0000-4000-8000-0000000000ff",
            },
            { ...plan.identity, generation: plan.identity.generation + 1 },
            {
              ...plan.identity,
              controlVersion: plan.identity.controlVersion + 1,
            },
            { ...plan.identity, installationId: "wrong-installation" },
          ])
            await expect(
              resolveTartCleanupRuntime(
                new SQLiteRuntimeBindings(storage),
                secrets,
                { ...plan, identity: wrongIdentity },
                authorization,
                1,
                clock,
                cleanupTransport,
              ),
            ).rejects.toThrow(
              "Exact Tart cleanup operation or current revision is unavailable",
            );
          await expect(
            resolveTartCleanupRuntime(
              new SQLiteRuntimeBindings(storage),
              secrets,
              plan,
              authorization,
              1,
              clock,
            ),
          ).rejects.toThrow();
          const failingTransport: RuntimeAgentJsonTransport = {
            async exchangeJson() {
              throw new Error("synthetic mTLS exchange failure");
            },
          };
          await expect(
            resolveTartCleanupRuntime(
              new SQLiteRuntimeBindings(storage),
              secrets,
              plan,
              authorization,
              1,
              clock,
              failingTransport,
            ),
          ).rejects.toThrow("synthetic mTLS exchange failure");
          wrongNativeNamespace = true;
          await expect(
            resolveTartCleanupRuntime(
              new SQLiteRuntimeBindings(storage),
              secrets,
              plan,
              authorization,
              1,
              clock,
              cleanupTransport,
            ),
          ).rejects.toThrow("Tart cleanup Runtime Agent identity changed");
          wrongNativeNamespace = false;
          cleanupAuthorizationChecksPassed = true;
        }
        const resolved = await resolveTartCleanupRuntime(
          new SQLiteRuntimeBindings(storage),
          secrets,
          plan,
          authorization,
          1,
          clock,
          cleanupTransport,
        );
        if (!cleanupActionOwnerCheckPassed) {
          const before = cleanupActionCount;
          await expect(() =>
            resolved.runtime.inspect({
              ...plan.identity,
              allocationId: "80000000-0000-4000-8000-0000000000ff",
            }),
          ).toThrow(
            "Tart cleanup action identity differs from its authorization",
          );
          expect(cleanupActionCount).toBe(before);
          cleanupActionOwnerCheckPassed = true;
        }
        return resolved;
      },
      ssh: {
        async verify(input) {
          expect(input.host).toBe("192.0.2.44");
          expect(input.port).toBe(22);
          expect(input.hostPublicKey).toBe(hostPublicKey);
          expect(input.hostKeyFingerprint).toBe(hostKeyFingerprint);
          expect(input.privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
          expect(input.guestOS).toBe(guestOs);
          expect(input.architecture).toBe("arm64");
          return {
            authenticated: true,
            username: input.username,
            hostKeyFingerprint: input.hostKeyFingerprint,
            clientPublicKeyFingerprint: input.clientPublicKeyFingerprint,
            guestOS: input.guestOS,
            architecture: input.architecture,
            scratchWritable: true,
          };
        },
      },
    });
    const { worker, leases } = composition;
    expect(await worker.run(operation?.id ?? "")).toBe(true);
    if (unavailable || missingMember || lostReceipt) {
      clock += 3_000;
      await worker.run(operation?.id ?? "");
      expect(
        await storage.get("SELECT phase FROM tickets WHERE id=?", [
          ticket.ticketId,
        ]),
      ).not.toMatchObject({ phase: "ready" });
      expect(cloneCount).toBe(unavailable ? 0 : 1);
      expect(savedBootstrap).toBeUndefined();
      expect(guestChecks).toBe(lostReceipt ? 1 : 0);
      return;
    }
    expect(cloneCount).toBe(1);
    clock += 3_000;
    expect(await worker.run(operation?.id ?? "")).toBe(true);
    expect(cloneCount).toBe(1);
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "ready" });

    if (project) {
      expect(guestChecks).toBe(2);
      expect((await store.member(ticket.ticketId))?.endpoint).toMatchObject({
        guest: "linux",
        keyRemoved: true,
        peerId: "guest",
      });
    }
    expect(await worker.reconcile()).toBe(1);
    expect(guestChecks).toBe(project ? 3 : 0);
    const claim = await leases.renew(
      consumerId,
      ticket.ticketId,
      "tart-claim",
      { generation: 1, expectedLeaseVersion: 2, maximumTtlSeconds: 900 },
    );
    expect(claim.outcome).toBe("pending");
    if (claim.outcome !== "pending")
      throw new Error("claim did not enter ledger");
    expect(await leases.reconcilePending()).toBe(1);
    expect(
      (await leases.get(consumerId, ticket.ticketId, claim.renewal.id))?.state,
    ).toBe("confirmed");
    expect(
      await storage.get<{ state: string }>(
        "SELECT json_extract(result_json,'$.integrity.state') AS state FROM operations WHERE id=?",
        [operation?.id],
      ),
    ).toEqual({ state: "healthy" });
    if (project && observation?.presence === "present") {
      // Losing the guest endpoint must not look healthy merely because
      // the VM's original NAT address and SSH receipt are unchanged.
      const saved = observation;
      const { projectEndpoint, ...withoutEndpoint } = saved;
      expect(projectEndpoint).toBeDefined();
      observation = withoutEndpoint;
      clock += 30_001;
      expect(await worker.reconcile()).toBe(1);
      expect(
        await storage.get(
          "SELECT json_extract(result_json,'$.integrity.state') AS state FROM operations WHERE id=?",
          [operation?.id],
        ),
      ).toEqual({ state: "unknown" });
      observation = saved;
    }
    clock += 30_001;
    auditInventoryUnknown = true;
    expect(await worker.reconcile()).toBe(1);
    expect(
      await storage.get<{ state: string }>(
        "SELECT json_extract(result_json,'$.integrity.state') AS state FROM operations WHERE id=?",
        [operation?.id],
      ),
    ).toEqual({ state: "unknown" });
    auditInventoryUnknown = false;
    clock += 30_001;
    expect(await worker.reconcile()).toBe(1);
    expect(
      await storage.get<{ state: string }>(
        "SELECT json_extract(result_json,'$.integrity.state') AS state FROM operations WHERE id=?",
        [operation?.id],
      ),
    ).toEqual({ state: "healthy" });
    expect(
      await storage.get<{
        phase: string;
        lease_state: string;
        observed_state: string;
        expires_at_ms: bigint;
      }>(
        "SELECT t.phase,l.state AS lease_state,a.observed_state,l.expires_at_ms FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id WHERE t.id=?",
        [ticket.ticketId],
      ),
    ).toMatchObject({
      phase: "ready",
      lease_state: "active",
      observed_state: "running",
    });

    const access = await createLeaseAccess(
      storage,
      new SQLiteLeaseAccessReadStore(storage),
      () => clock,
      secrets,
    ).get(consumerId, ticket.ticketId, "tart-access", 1);
    expect(access.access.host).toBe("192.0.2.44");
    expect(access.authentication.kind).toBe("ephemeral_private_key");
    const renewal = await leases.renew(
      consumerId,
      ticket.ticketId,
      "tart-renew",
      { generation: 1, expectedLeaseVersion: 3, maximumTtlSeconds: 900 },
    );
    expect(renewal.outcome).toBe("pending");
    if (renewal.outcome !== "pending")
      throw new Error("renewal did not enter ledger");
    expect(await leases.reconcilePending()).toBe(1);
    expect(
      (await leases.get(consumerId, ticket.ticketId, renewal.renewal.id))
        ?.state,
    ).toBe("confirmed");

    if (project) api.offline = true;
    await composition.tickets.cancel(ticket.ticketId, consumerId);
    const replacementRevisionId = "80000000-0000-4000-8000-00000000000e";
    await storage.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,2,'synthetic://replacement','test-host',?,?,?,?)",
        params: [
          replacementRevisionId,
          connectionId,
          runtimeId,
          clock,
          JSON.stringify({ testFixture: true }),
          clock,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET enabled=0,current_revision_id=? WHERE id=?",
        params: [replacementRevisionId, connectionId],
      },
    ]);
    const cleanup = await storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation?.allocationId],
    );
    cleanupInventoryUnknown = true;
    expect(await worker.run(cleanup?.id ?? "")).toBe(true);
    expect(cleanupAuthorizationChecksPassed).toBe(true);
    expect(cleanupActionOwnerCheckPassed).toBe(true);
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "committed" });
    cleanupInventoryUnknown = false;
    if (networkMode === "trusted_nat") {
      cleanupStopUnverified = true;
      clock += 30_000;
      expect(await worker.run(cleanup?.id ?? "")).toBe(true);
      expect(
        await storage.get(
          "SELECT state FROM capacity_claims WHERE allocation_id=?",
          [allocation?.allocationId],
        ),
      ).toMatchObject({ state: "committed" });
      cleanupStopUnverified = false;
    }
    clock += 30_000;
    expect(await worker.run(cleanup?.id ?? "")).toBe(true);
    expect(
      await storage.get("SELECT phase FROM tickets WHERE id=?", [
        ticket.ticketId,
      ]),
    ).toMatchObject({ phase: "released" });
    expect(
      await storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [allocation?.allocationId],
      ),
    ).toMatchObject({ state: "released" });
    expect(cloneCount).toBe(1);
    if (project) {
      await managedNetworks.reconcile();
      const pending = await store.member(ticket.ticketId);
      expect(pending).toMatchObject({ released: true, state: "attached" });
      expect(api.rows.peers).toHaveLength(1);
      if (!pending) throw Error("VM cleanup lost its original membership");
      await expect(store.assertEndpointActive(pending)).rejects.toThrow(
        "endpoint_no_longer_active",
      );
      api.offline = false;
      await managedNetworks.reconcile();
      expect((await store.member(ticket.ticketId))?.state).toBe("detached");
      expect(api.rows.peers).toEqual([]);
      expect(api.rows.policies).toEqual([]);
      expect(guestChecks).toBe(4);
      return;
    }
    // No host/provider/node hint: same image version, Linux container request,
    // same composed services. Disabled Tart connection must not affect Docker.
    const containerRequest = {
      ...request(),
      image: { versionId: "20000000-0000-4000-8000-000000000003" },
      kind: "container",
      guestOs: "linux",
    };
    // The preceding recovery advances the fixture clock; refresh the synthetic
    // container observation as the real background observer would do.
    await storage.run(
      "UPDATE nodes SET observed_at_ms=?,version=version+1 WHERE id='40000000-0000-4000-8000-000000000001'",
      [clock],
    );
    const container = await composition.tickets.acquire(
      consumerId,
      "mixed-linux",
      containerRequest,
    );
    const containerAllocation = await composition.tickets.reserveNext();
    expect(containerAllocation?.nodeId).toBe(
      "40000000-0000-4000-8000-000000000001",
    );
    await worker.reconcile();
    const containerView = await createTicketQueries(storage, () => clock).get(
      consumerId,
      container.ticketId,
    );
    expect(containerView).toMatchObject({
      phase: "ready",
      placement: {
        provider: "docker",
        guestOs: "linux",
        architecture: "amd64",
      },
    });
    expect(
      (
        await createTicketQueries(storage, () => clock).get(
          consumerId,
          ticket.ticketId,
        )
      )?.placement,
    ).toMatchObject({
      provider: "tart",
      guestOs: "macos",
      architecture: "arm64",
    });
    expect(cloneCount).toBe(1);
    await composition.tickets.cancel(container.ticketId, consumerId);
    await worker.reconcileCleanupLane();
    expect(
      await createTicketQueries(storage, () => clock).get(
        consumerId,
        container.ticketId,
      ),
    ).toMatchObject({ phase: "released", cleanupStatus: "complete" });
    expect(
      await storage.get(
        "SELECT count(*) n FROM capacity_claims WHERE state<>'released'",
      ),
    ).toMatchObject({ n: 0n });
    const profile = await storage.get<{ version: bigint }>(
      "SELECT version FROM network_profiles WHERE id=?",
      [vmRequest.networkProfileId],
    );
    await new SQLiteProfileStore(storage, () => clock).newProfileRevision(
      "network",
      vmRequest.networkProfileId,
      Number(profile!.version),
      {
        config: {
          allowedEgress: [
            {
              cidr: "203.0.113.10/32",
              protocol: "tcp",
              ports: [8443],
              destinationScope: "host",
            },
          ],
          allowedIngressSourceCidrs: [],
          ipv6: "disabled",
          ...(networkMode === "isolated" ? { tartMode: "isolated" } : {}),
        },
      },
    );
    await expect(
      service.acquire(consumerId, "host-scope-is-not-a-vm-grant", vmRequest),
    ).rejects.toMatchObject({ code: "environment_unsupported" });
  });
});

describe("environment request selection", () => {
  const consumerId = "10000000-0000-4000-8000-000000000001";
  it("selects by guest OS without a host/provider hint and reports the allocated artifact OS", async () => {
    const { service, storage, now } = await fixture();
    // Physical host OS is unrelated to the container OS.
    await storage.run("UPDATE machines SET host_os='macos'");
    const acquired = await service.acquire(consumerId, "guest-linux", {
      ...request(),
      guestOs: "linux",
    });
    expect(await service.reserveNext()).not.toBeNull();
    const ticket = await createTicketQueries(storage, () => now).get(
      consumerId,
      acquired.ticketId,
    );
    expect(ticket?.acceptedRequest.guestOs).toBe("linux");
    expect(ticket?.placement?.guestOs).toBe("linux");
    // Replay must not require current availability or produce another Ticket.
    await storage.run("UPDATE nodes SET admission='disabled'");
    expect(
      (
        await service.acquire(consumerId, "guest-linux", {
          ...request(),
          guestOs: "linux",
        })
      ).ticketId,
    ).toBe(acquired.ticketId);
  });
  it("rejects absent guest OS capability without making a Ticket, but queues compatible capacity pressure", async () => {
    const { service, storage, now } = await fixture();
    expect(
      await service.preview(consumerId, { ...request(), guestOs: "windows" }),
    ).toMatchObject({ availability: "unsupported", eligibleNodeIds: [] });
    await expect(
      service.acquire(consumerId, "guest-windows", {
        ...request(),
        guestOs: "windows",
      }),
    ).rejects.toMatchObject({ code: "environment_unsupported" });
    await expect(
      service.acquire(consumerId, "future-provider", {
        ...request(),
        allowedProviders: ["future_vm"],
      }),
    ).rejects.toMatchObject({ code: "environment_unsupported" });
    expect(await storage.get("SELECT count(*) n FROM tickets")).toMatchObject({
      n: 0n,
    });
    await service.acquire(
      consumerId,
      "os-capacity-first",
      heavierRequest(2000),
    );
    await service.reserveNext();
    expect(
      await service.preview(consumerId, {
        ...heavierRequest(2000),
        guestOs: "linux",
      }),
    ).toMatchObject({ availability: "temporarily_unavailable" });
    const next = await service.acquire(consumerId, "os-capacity-second", {
      ...heavierRequest(2000),
      guestOs: "linux",
    });
    expect(await service.reserveNext()).toBeNull();
    expect(
      (
        await createTicketQueries(storage, () => now).get(
          consumerId,
          next.ticketId,
        )
      )?.scheduling,
    ).toMatchObject({
      availability: "temporarily_unavailable",
      matchingNodeCount: 1,
      reasonCodes: expect.arrayContaining(["capacity_exhausted"]),
    });
  });
  it("classifies stale observation as temporary, not an unsupported OS", async () => {
    const { service, storage } = await fixture();
    await storage.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.expiresAt','2000-01-01T00:00:00.000Z')",
    );
    expect(
      await service.preview(consumerId, { ...request(), guestOs: "linux" }),
    ).toMatchObject({
      availability: "temporarily_unavailable",
      reasons: expect.arrayContaining(["capabilities_expired"]),
    });
  });
});

it.each([
  ["smb", ["."], true],
  ["smb", ["project-a"], false],
  ["local", ["."], false],
  ["nfs", ["."], false],
] as const)(
  "SMB root selection requires an exact profile grant (%s %j)",
  async (kind, paths, allowed) => {
    const f = await fixture();
    const consumerId = "10000000-0000-4000-8000-000000000001";
    await f.storage.run(
      "INSERT INTO storage_profile_revisions(id,profile_id,revision,kind,config_json,created_at_ms) VALUES('b0000000-0000-4000-8000-000000000003','b0000000-0000-4000-8000-000000000001',2,?,?,?)",
      [
        kind,
        JSON.stringify({
          sourceRef: "/exact-smb-library",
          allowedModes: ["read_write"],
          allowedSubpaths: paths,
        }),
        f.now,
      ],
    );
    await f.storage.run(
      "UPDATE storage_profiles SET current_revision_id='b0000000-0000-4000-8000-000000000003' WHERE id='b0000000-0000-4000-8000-000000000001'",
    );
    const attempt = f.sourceService.acquire(consumerId, "explicit-root", {
      ...request(),
      storage: [
        {
          storageProfileId: "b0000000-0000-4000-8000-000000000001",
          authorizedSubpath: ".",
          mountPath: "/workspace/library",
          mode: "read_write",
        },
      ],
    });
    if (allowed) {
      expect(await attempt).toMatchObject({ ticketId: expect.any(String) });
    } else
      await expect(attempt).rejects.toThrow("frozen profile authorization");
  },
);

describe("power evidence at Ticket admission", () => {
  const mid = "50000000-0000-4000-8000-000000000001";
  const owner = "10000000-0000-4000-8000-000000000001";
  const wol = {
    broadcastAddress: "192.0.2.255",
    macAddress: "11:22:33:44:55:66",
  };
  async function prepare() {
    const f = await fixture();
    const { now, storage } = f;
    await storage.run(
      "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
      ["energy-test", now],
    );
    await storage.run(
      "INSERT INTO host_enrollments(id,host_identity,machine_id,device_credential_hash,device_last_seen_at_ms,device_boot_id,device_boot_seen_at_ms,device_presence) VALUES('demo','demo',?,'demo',?,'firstboot',?,'absent')",
      [mid, now, now - 1200000],
    );
    let online = true,
      plugOn = true;
    const meter = {
      state: async () => plugOn,
      set: async (on: boolean) => {
        plugOn = on;
        online = false;
      },
      watts: async () => 0,
    };
    const store = new SQLiteEnergyStore(storage);
    const send = vi.fn(async () => {});
    const power = new DevicePower(
      store,
      { commandState: () => (online ? "ready" : "offline"), call: vi.fn() },
      new SmartPlugs(
        store.plugs,
        [testPlug(meter)],
        { put: async () => "demo", get: async () => "demo", remove: vi.fn() },
        () => now,
      ),
      () => now,
      send,
    );
    const plug = {
      model: "cuco.plug.v3" as const,
      deviceId: "1234",
      address: "192.0.2.44",
      token: "b".repeat(32),
    };
    await power.configure(
      mid,
      PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
    );
    const { plugs } = await power.plugs.register({
      deviceId: plug.deviceId,
      address: plug.address,
      token: plug.token,
    });
    await power.plugs.bind(mid, {
      peripheralId: plugs[0]!.peripheralId,
      expectedBindingId: null,
    });
    return {
      ...f,
      send,
      power,
      store,
      meter,
      off: () => {
        online = false;
      },
    };
  }

  async function coldMachine() {
    const f = await prepare();
    const { storage, now, off } = f;

    await storage.run(
      "UPDATE machines SET observed_power='unknown',power_lifecycle='off_expected',power_cycle_id='cycle',power_transition_id='shutdown',shutdown_accepted_at_ms=?,wake_not_before_ms=?,power_transition_deadline_ms=?,power_stop_reason='energy',energy_settings_json=?,version=version+1 WHERE id=?",
      [
        now - 60000,
        now - 30000,
        now + 300000,
        JSON.stringify({ energySaving: true, wol }),
        mid,
      ],
    );
    await storage.run(
      "UPDATE host_enrollments SET device_last_seen_at_ms=? WHERE machine_id=?",
      [now - 120000, mid],
    );
    off();

    return f;
  }
  it.each(["forceShutdown", "forceRestart"] as const)(
    "invalidates the previous boot after %s until a new device report",
    async (action) => {
      const { service, now, storage, power, meter, store } = await prepare();
      const devices = new SQLiteHostEnrollmentStore(storage);
      const ticket = await service.acquire(owner, "cut", request());
      expect(
        (await power.request(mid, action, (await power.view(mid)).bindingId))
          .state,
      ).toBe("accepted");
      expect(await meter.state()).toBe(action === "forceRestart");
      expect(
        (await loadMachineAdmission(storage, mid, now)).context.power,
      ).toBe("unavailable");
      expect(await service.reserveNext()).toBeNull();
      await devices.syncDevice("demo", now + 1, undefined, {
        bootId: "firstboot",
        presence: "absent",
      });
      expect(await store.read(mid, now + 1)).toMatchObject({
        online: false,
        lifecycle: action === "forceRestart" ? "unknown" : "off_confirmed",
      });
      if (action === "forceShutdown")
        await power.request(
          mid,
          "restorePower",
          (await power.view(mid)).bindingId,
        );
      expect(await service.reserveNext()).toBeNull();
      await devices.syncDevice("demo", now + 2, undefined, {
        bootId: "secondboot",
        presence: "absent",
      });
      await devices.syncDevice("demo", now + 3, undefined, {
        bootId: "firstboot",
        presence: "present",
      });
      expect(await store.read(mid, now + 3)).toMatchObject({
        online: true,
        boot: "secondboot",
        lifecycle: "idle",
      });
      const resumed = createTicketService({ storage, now: () => now + 3 });
      expect(await resumed.reserveNext()).toMatchObject({
        ticketId: ticket.ticketId,
      });
    },
  );
  it.each([true, false])(
    "rechecks demand if CPU disappears during a plug read (on=%s)",
    async (on) => {
      const { service, storage, power, meter, send } = await coldMachine();
      await power.configure(mid, {
        ...(await power.settings(mid)),
        acRecoveryFallback: null,
      });
      await service.acquire(owner, "lost-during-io", request());
      expect(await service.reserveNext()).toBeNull();
      const set = vi.spyOn(meter, "set");
      vi.spyOn(meter, "state").mockImplementationOnce(async () => {
        await storage.run(
          "UPDATE capacity_pools SET system_cpu_millis=total_cpu_millis WHERE machine_id=?",
          [mid],
        );
        return on;
      });
      await power.tick();
      expect(send).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
      expect(
        await storage.get(
          "SELECT state FROM operations WHERE kind='environment.power'",
        ),
      ).toEqual({ state: "cancelled" });
    },
  );
  it("keeps an energy shutdown eligible for WOL when the outlet is already on", async () => {
    const { service, storage, power, meter, send } = await coldMachine();
    await power.configure(mid, {
      ...(await power.settings(mid)),
      acRecoveryFallback: null,
    });
    const set = vi.spyOn(meter, "set");
    expect(
      await power.request(
        mid,
        "restorePower",
        (await power.view(mid)).bindingId,
      ),
    ).toMatchObject({
      state: "accepted",
    });
    expect(set).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(
      await storage.get("SELECT power_stop_reason FROM machines WHERE id=?", [
        mid,
      ]),
    ).toEqual({ power_stop_reason: "energy" });
    await service.acquire(owner, "still-wanted", request());
    expect(await service.reserveNext()).toBeNull();
    await power.tick();
    expect(send).toHaveBeenCalledExactlyOnceWith(wol);
  });
  it("selects the same automatic route at Ticket admission and actual dispatch", async () => {
    const { service, storage, power, send } = await coldMachine();
    await storage.run("UPDATE machines SET energy_settings_json=? WHERE id=?", [
      JSON.stringify({ energySaving: true, wol: { mode: "auto" } }),
      mid,
    ]);
    await service.acquire(owner, "auto-wake", request());
    await service.reserveNext();
    expect(
      await storage.get(
        "SELECT id FROM operations WHERE kind='environment.power' AND state='planned'",
      ),
    ).toBeUndefined();
    await storage.run(
      "UPDATE host_enrollments SET snapshot_json=? WHERE machine_id=?",
      [
        JSON.stringify({
          wolInterfaces: [
            {
              name: "eth0",
              macAddress: wol.macAddress,
              address: "192.0.2.4",
              prefix: 24,
            },
          ],
        }),
        mid,
      ],
    );
    expect(await service.reserveNext()).toBeNull();
    await power.tick();
    expect(send).toHaveBeenCalledExactlyOnceWith(wol);
  });
  async function planWakeWithActiveTicket(limit: number | null) {
    const f = await coldMachine();
    const { service, storage } = f;
    // Model another active ticket without consuming this machine's capacity.
    const active = await service.acquire(owner, "other", request());
    await storage.run("UPDATE tickets SET phase='reserved' WHERE id=?", [
      active.ticketId,
    ]);
    await storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxActiveTickets',CAST(? AS INTEGER)) WHERE id=?",
      [limit, owner],
    );
    await service.acquire(owner, "cold", request());
    expect(await service.reserveNext()).toBeNull();
    const planned = await storage.get(
      "SELECT id FROM operations WHERE kind='environment.power' AND state='planned'",
    );
    expect(await storage.all("SELECT id FROM capacity_claims")).toEqual([]);
    return { ...f, planned };
  }
  it("plans and dispatches WOL with an unlimited active-ticket quota", async () => {
    const { power, send, planned } = await planWakeWithActiveTicket(null);
    expect(planned).toBeDefined();
    await power.tick();
    expect(send).toHaveBeenCalledExactlyOnceWith(wol);
  });
  it("does not plan a wake at the active-ticket limit", async () => {
    const { power, send, planned } = await planWakeWithActiveTicket(1);
    expect(planned).toBeUndefined();
    await power.tick();
    expect(send).not.toHaveBeenCalled();
  });
  it("cancels a planned wake when the active-ticket limit is reached before dispatch", async () => {
    const { storage, power, send, planned } = await planWakeWithActiveTicket(2);
    expect(planned).toBeDefined();
    await storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxActiveTickets',1),version=version+1 WHERE id=?",
      [owner],
    );
    await power.tick();
    expect(send).not.toHaveBeenCalled();
    expect(
      await storage.get("SELECT state FROM operations WHERE id=?", [
        planned!.id,
      ]),
    ).toEqual({ state: "cancelled" });
  });
  it("skips WOL if free CPU disappeared after the wake was planned", async () => {
    const { service, storage, power, send } = await coldMachine();
    await service.acquire(owner, "lost-capacity", request());
    expect(await service.reserveNext()).toBeNull();
    const op = await storage.get(
      "SELECT id FROM operations WHERE kind='environment.power' AND state='planned'",
    );
    expect(op).toBeDefined();
    await storage.run(
      "UPDATE capacity_pools SET system_cpu_millis=total_cpu_millis,version=version+1 WHERE machine_id=?",
      [mid],
    );
    await power.tick();
    expect(send).not.toHaveBeenCalled();
    expect(
      await storage.get("SELECT state FROM operations WHERE id=?", [op!.id!]),
    ).toEqual({ state: "cancelled" });
  });
  it("still sends one wake when only the smaller coalesced request fits", async () => {
    const { service, storage, power, send } = await coldMachine();
    await service.acquire(owner, "large", heavierRequest(2000));
    await service.acquire(owner, "small", request());
    expect(await service.reserveNext()).toBeNull();
    const op = await storage.get(
      "SELECT json_array_length(result_json,'$.waiting') n FROM operations WHERE kind='environment.power' AND state='planned'",
    );
    expect(op?.n).toBe(2n);
    await storage.run(
      "UPDATE capacity_pools SET system_cpu_millis=total_cpu_millis-1000,version=version+1 WHERE machine_id=?",
      [mid],
    );
    await power.tick();
    expect(send).toHaveBeenCalledExactlyOnceWith(wol);
    expect(await storage.all("SELECT id FROM capacity_claims")).toEqual([]);
  });
  it("does not reserve on a machine with an unresolved power command", async () => {
    const { service, storage, now, power } = await prepare();

    await storage.run(
      "INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms) VALUES('evidence',?,1,1,'power.execution','power','old','unknown','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','{}','{}',?,?,?,?)",
      [mid, now, now + 60000, now, now],
    );
    await storage.run(
      "UPDATE machines SET power_review_id='evidence',power_lifecycle='idle' WHERE id=?",
      [mid],
    );
    await service.acquire(owner, "unresolved-power", request());

    expect((await power.view(mid)).policyStatus).toBe("review");
    expect(await service.reserveNext()).toBeNull();
  });
  it("reserves on a ready standby when the remaining window is shorter than a wake attempt", async () => {
    const { service, storage, now } = await coldMachine();
    const m2 = mid.replace(/1$/, "2"),
      n2 = "40000000-0000-4000-8000-000000000002";
    await storage.run(
      "INSERT INTO machines(id,name,usage_mode,host_os,architecture,admission,observed_power,energy_settings_json,created_at_ms,updated_at_ms) VALUES(?,'backup','dedicated','linux','amd64','enabled','on',?,?,?)",
      [m2, JSON.stringify({ preference: "standby" }), now, now],
    );
    await storage.run(
      "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,created_at_ms,updated_at_ms) VALUES('90000000-0000-4000-8000-000000000002',?,4000,8192,10000,1000,1024,1000,?,?)",
      [m2, now, now],
    );
    await storage.run(
      "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES('80000000-0000-4000-8000-000000000004','docker','docker_engine','backup-engine',?)",
      [now],
    );
    await storage.run(
      "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES('80000000-0000-4000-8000-000000000005','docker','80000000-0000-4000-8000-000000000004',?,?)",
      [now, now],
    );
    await storage.run(
      "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES('80000000-0000-4000-8000-000000000006','80000000-0000-4000-8000-000000000005',1,'fixture','2','80000000-0000-4000-8000-000000000004',?,'{}',?)",
      [now, now],
    );
    await storage.run(
      "UPDATE provider_connections SET current_revision_id='80000000-0000-4000-8000-000000000006' WHERE id='80000000-0000-4000-8000-000000000005'",
    );
    await storage.run(
      "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,observed_at_ms,created_at_ms,updated_at_ms,config_json) SELECT ?,?,'backup','docker','80000000-0000-4000-8000-000000000005','80000000-0000-4000-8000-000000000004','90000000-0000-4000-8000-000000000002','enabled','healthy',capabilities_json,observed_at_ms,created_at_ms,updated_at_ms,config_json FROM nodes WHERE machine_id=?",
      [n2, m2, mid],
    );
    await storage.run(
      "UPDATE consumers SET authorization_json=json_set(authorization_json,'$.nodeIds',json_array('40000000-0000-4000-8000-000000000001',?)) WHERE id=?",
      [n2, owner],
    );

    const r = request();
    const ticket = await service.acquire(owner, "short", {
      ...r,
      lease: { ...r.lease, queueTimeoutSeconds: 2 },
    });
    expect(await service.reserveNext()).toMatchObject({
      ticketId: ticket.ticketId,
      nodeId: n2,
    });
    expect(
      await storage.all(
        "SELECT id FROM operations WHERE kind='environment.power'",
      ),
    ).toEqual([]);
  });
});
