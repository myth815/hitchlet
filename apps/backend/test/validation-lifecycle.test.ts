import { createTicketService } from "../src/bootstrap/sqlite/tickets.js";
import { DockerSshConnections } from "../src/bootstrap/providers/runtime/docker-connections.js";
import { SQLiteImagePublicationStore } from "@hitchlet/sqlite/images";
import { ImagePublicationService } from "@hitchlet/images";
import { validAttestedCapability } from "@hitchlet/inventory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "@hitchlet/sqlite";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";
import type { TartFactsForRevision } from "../src/bootstrap/providers/runtime/runtime-credentials.js";
import type { AdminService } from "../src/workflows/manage-platform/inventory-admin.js";
import { createInventoryAdmin } from "../src/bootstrap/sqlite/inventory.js";
import {
  createOperationWorker,
  AllocationCreateCalls,
} from "../src/bootstrap/sqlite/operation-worker.js";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { PersistentSimulator } from "../src/bootstrap/providers/simulator.js";
import { TartExecutionProvider } from "@hitchlet/provider-tart/provider";
import { SQLiteAccessMaterialStore } from "@hitchlet/sqlite/access";
import { createManagementService } from "../src/bootstrap/sqlite/management.js";
import { NodeCapabilityAttestationSchema } from "@hitchlet/contracts/admin";
import type {
  TartAllocationIdentity,
  TartGuestBootstrapReceipt,
  TartGuestBootstrapRequest,
  TartInspection,
  TartNetworkCleanupReceipt,
  TartNetworkPlan,
  TartReconcileRequest,
} from "@hitchlet/contracts/internal";
import { createEd25519Fixture } from "./fixtures/ed25519.js";
import type {
  ExecutionPort,
  ReadyReceipt,
  OwnedResource,
  ProvisionPlan,
} from "@hitchlet/execution-contract";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const close of cleanup.splice(0).reverse()) await close();
});

function syntheticTartNetworkObservation(
  identity: TartAllocationIdentity,
  network: TartNetworkPlan,
  vmName: string,
  now: number,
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
        device: "51",
        inode: "1024",
        macAddress: "02:00:00:00:00:51",
      },
      observedAt: new Date(now).toISOString(),
    };
  const readback = {
    allow: ["in proto tcp 192.0.2.0/24 port 22"],
    block: ["in 0.0.0.0/0", "out 0.0.0.0/0"],
    ruleCount: 99,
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
      device: "51",
      inode: "1024",
      macAddress: "02:00:00:00:00:51",
    },
    process: { pid: 451, startedAt: new Date(now - 1000).toISOString() },
    control: { transport: "unix_stream_fd" as const, connected: true as const },
    readback,
    observedAt: new Date(now).toISOString(),
  };
}

function syntheticTartNetworkCleanup(
  identity: TartAllocationIdentity,
  network: TartNetworkPlan,
  vmName: string,
  now: number,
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
      device: "51",
      inode: "1024",
      macAddress: "02:00:00:00:00:51",
    },
    process: { pid: 451, startedAt: new Date(now - 1000).toISOString() },
    processExitObserved: true,
    readback: {
      allow: [],
      block: ["in 0.0.0.0/0", "out 0.0.0.0/0"],
      ruleCount: 4,
    },
    observedAt: new Date(now).toISOString(),
  };
}

type ProcessMessage = {
  phase: string;
  snapshot?: {
    op: Record<string, string | number | bigint | null>;
    token: string;
    receipt: ReadyReceipt;
    objects: readonly OwnedResource[];
  };
  report?: {
    state: string;
    testOutcome: string;
    cleanupStatus: string;
    checks: Record<string, unknown>;
  };
  claim?: { state: string };
  cleanup?: { result_json: string };
  createCount?: number;
  sendCount?: number;
  effectPlan?: ProvisionPlan;
  effectResultJson?: string;
  claimed?: boolean;
  lateReadyCode?: string;
};
async function controllerProcess(
  input: Record<string, unknown>,
  expectedPhase: string,
) {
  const spec = join(String(input.dir), `process-${randomUUID()}.json`);
  await writeFile(
    spec,
    JSON.stringify(input, (_key, value) =>
      typeof value === "bigint" ? Number(value) : value,
    ),
  );
  const child = fork(
    fileURLToPath(
      new URL("./fixtures/validation-process.mjs", import.meta.url),
    ),
    [spec],
    {
      execPath: process.execPath,
      serialization: "advanced",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exited;
  });
  const message = await new Promise<ProcessMessage>((resolve, reject) => {
    child.on("message", (value: ProcessMessage & { message?: string }) => {
      if (value.phase === expectedPhase) resolve(value);
      else if (value.phase === "error") reject(new Error(value.message));
    });
    child.once("error", reject);
    void exited.then(([code, signal]) =>
      reject(
        new Error(
          `Controller exited before ${expectedPhase}: ${String(code ?? signal)} ${stderr}`,
        ),
      ),
    );
  });
  return {
    message,
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
    exited,
  };
}

async function fixture(
  options: {
    blocked?: boolean;
    capacity?: number;
    enabledExecutionMode?: "disabled" | "simulator" | "docker" | "tart";
    tartMode?: "isolated" | "trusted_nat";
    dockerTransport?: "ssh" | "device";
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-validation-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const db = await openStorage(dir);
  cleanup.push(() => db.close().catch(() => undefined));
  let time = Date.now();
  const now = () => time;
  const adminId = randomUUID(),
    installationId = randomUUID(),
    denyId = randomUUID();
  await db.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES(?,'validation test','human','admin',?, '{}',?,?)",
      params: [
        adminId,
        JSON.stringify({
          imageIds: "all",
          nodeIds: "all",
          networkProfileIds: "all",
          storageProfileIds: "all",
        }),
        time,
        time,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
      params: [installationId, time],
    },
    {
      kind: "run",
      sql: "INSERT INTO platform_network_deny_revisions(id,revision,management_deny_rules_json,reason,created_by_consumer_id,created_at_ms) VALUES(?,1,'[]','test baseline',?,?)",
      params: [denyId, adminId, time],
    },
  ]);
  const providerEvidence = {
    engineId: "validation-engine",
    dockerVersion: "29.5.2",
    apiVersion: "1.54",
    minimumApiVersion: "1.40",
    os: "linux",
    architecture: "amd64",
    transport: options.dockerTransport ?? "ssh",
    cpuCount: 8,
    memoryBytes: 8 * 1024 ** 3,
    containerCount: 0,
    unmanagedContainerCount: 0,
  };
  const admin = createInventoryAdmin(db, {
    now: now,
    readSecret: async () => "test secret",
    enabledExecutionMode: options.enabledExecutionMode,
    dockerFactsForRevision: async () => providerEvidence,
  });
  const connectionId = randomUUID();
  const runtimeId = randomUUID();
  const revisionId = randomUUID();
  await db.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,'docker','docker_engine',?,?)",
      params: [runtimeId, providerEvidence.engineId, time],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,'docker',?,?,?)",
      params: [connectionId, runtimeId, time, time],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,'ssh://docker.fixture:22','fixture',?,json_object('transport','ssh','attachment',json_object('identity','fixture')),?,?,?,?)",
      params: [
        revisionId,
        connectionId,
        "secret:" + "a".repeat(32),
        runtimeId,
        time,
        JSON.stringify(providerEvidence),
        time,
      ],
    },
    {
      kind: "run",
      sql: "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
      params: [revisionId, connectionId],
    },
  ]);
  const machine = await admin.createMachine({
    name: "fixture",
    hostOs: "linux",
    architecture: "amd64",
    capacity: {
      cpuMillis: options.capacity ?? 4000,
      memoryMiB: 4000,
      scratchMiB: 4000,
    },
    operatorId: adminId,
  });
  await db.run(
    "INSERT INTO host_enrollments(id,host_identity,machine_id) VALUES('fixture','fixture',?)",
    [machine.id],
  );
  const node = await admin.registerNode({
    name: "fixture",
    machineId: machine.id,
    connectionId,
    operatorId: adminId,
  });
  const network = await admin.createProfile("network", {
    name: "test network",
    config: {
      tartMode: options.tartMode ?? "isolated",
      allowedEgress: [],
      allowedIngressSourceCidrs: ["10.0.0.0/8"],
      ipv6: "disabled",
    },
    authorizedConsumerIds: [adminId],
  });
  const config = {
    accessHost: "10.0.0.2",
    networkCidrBase: "172.30.0.0/16",
    userlandProxy: false,
    runtimeAgent: {
      id: randomUUID(),
      baseUrl: "https://agent.test",
      tokenSecretRef: `secret:${"b".repeat(32)}`,
      caSecretRef: `secret:${"c".repeat(32)}`,
      clientCertSecretRef: `secret:${"d".repeat(32)}`,
      clientKeySecretRef: `secret:${"e".repeat(32)}`,
    },
    managementDenyRevisionId: denyId,
    managementDenyRules: [],
  };
  const configured = await admin.configureNodeRuntime({
    nodeId: node.id,
    expectedVersion: 1,
    config,
    operatorId: adminId,
    requestId: randomUUID(),
  });
  await db.run(
    "UPDATE system_maintenance SET runtime_disks_json=? WHERE singleton=1",
    [
      JSON.stringify({
        [node.id]: {
          nodeId: node.id,
          state: "healthy",
          availableMiB: 100000,
          reserveMiB: 128,
          observedAtMs: time,
        },
      }),
    ],
  );
  const attest = () =>
    admin.attestNodeCapabilities({
      nodeId: node.id,
      expectedVersion: configured.version,
      engineId: "validation-engine",
      dockerVersion: "29.5.2",

      architecture: "amd64",
      checkedAt: new Date(time).toISOString(),
      report: {
        runId: randomUUID(),
        sha256: "a".repeat(64),
        scopes: Object.fromEntries(
          [
            "resourceLimits",
            "firewallInput",
            "firewallForward",
            "ipv6",
            "sshBootstrap",
            "cleanupRecovery",
          ].map((k) => [
            k,
            {
              status: "passed" as const,
              summary: "unit fixture only",
              evidenceRef: "test fixture",
            },
          ]),
        ),
      },
      networkProfileRevisionIds: [network.revisionId],
      operatorId: adminId,
      requestId: randomUUID(),
    });
  if (!options.blocked) await attest();
  const draft = await admin.createDraft({
    name: "test image",
    version: "1",
    architecture: "amd64",
    artifactRef: `docker.io/example/node@sha256:${"1".repeat(64)}`,
    digest: `sha256:${"1".repeat(64)}`,
    minimumResources: { cpuMillis: 100, memoryMiB: 128, scratchMiB: 0 },
    bootstrap: {
      mechanism: "hitchlet-node-ssh-v1",
      contractVersion: "1",
      identityReset: true,
    },
    access: {
      accessProtocols: ["ssh"],
      ports: [22],
      account: "workspace",
      allowedSourceCidrs: ["10.0.0.0/8"],
      discovery: "docker-published-port",
      readiness: "ssh-public-key-authenticated-fingerprint",
    },
    authorizedConsumerIds: [adminId],
  });
  const request = {
    versionId: draft.versionId,
    imageArtifactId: draft.artifactId,
    nodeId: node.id,
    networkProfileId: network.id,
    storage: [],
    resources: {
      request: { cpuMillis: 1000, memoryMiB: 1000, scratchMiB: 0 },
      limit: { cpuMillis: 1000, memoryMiB: 1000, scratchMiB: 0 },
      scratchEnforcement: "best_effort" as const,
      isolation: "shared_kernel" as const,
      accelerators: [],
    },
    deadlineSeconds: 1800,
    requestedBy: adminId,
  };
  const simulator = new PersistentSimulator(join(dir, "external"));
  // These workers are explicitly part of the same live controller instance.
  const createCalls = new AllocationCreateCalls();
  const worker = (execution: ExecutionPort = simulator, epoch = 1) =>
    createOperationWorker({
      createCalls,
      storage: db,
      execution,
      installationId,
      controllerEpoch: epoch,
      now,
    });
  const version = async () =>
    Number(
      (await db.get<{ entity_version: bigint }>(
        "SELECT entity_version FROM image_versions WHERE id=?",
        [draft.versionId],
      ))!.entity_version,
    );
  const claim = async () =>
    db.get<{ state: string }>(
      "SELECT state FROM capacity_claims ORDER BY created_at_ms LIMIT 1",
    );
  const cleanupId = async () =>
    String(
      (await db.get<{ id: string }>(
        "SELECT id FROM operations WHERE kind='allocation.cleanup' ORDER BY created_at_ms LIMIT 1",
      ))!.id,
    );
  return {
    dir,
    db,
    now,
    advance: (ms: number) => {
      time += ms;
    },
    admin,
    request,
    draft,
    node,
    network,
    machine,
    attest,
    worker,
    simulator,
    version,
    claim,
    cleanupId,
    installationId,
    config,
    providerEvidence,
  };
}

describe("Tart artifact draft persistence", () => {
  it("stores an arm64 local VM template as a Tart artifact without publishing it", async () => {
    const f = await fixture();
    const digest = `sha256:${"a".repeat(64)}`;
    const draft = await f.admin.createDraft({
      name: "Tart macOS test",
      version: "1",
      backendKind: "tart",
      kind: "vm",
      architecture: "arm64",
      guestOs: "macos",
      artifactRef: "sonoma-arm64",
      digest,
      minimumResources: { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 0 },
      bootstrap: {
        mechanism: "tart-guest-bootstrap-v1",
        contractVersion: "1",
        identityReset: true,
      },
      access: {
        accessProtocols: ["ssh"],
        ports: [22],
        account: "workspace",
        allowedSourceCidrs: ["10.0.0.0/8"],
        discovery: "guest_ipv4",
        readiness: "authenticated_ssh",
      },
      authorizedConsumerIds: [f.request.requestedBy],
    });

    expect(
      await f.db.get(
        "SELECT backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest FROM image_artifacts WHERE id=?",
        [draft.artifactId],
      ),
    ).toEqual({
      backend_kind: "tart",
      environment_kind: "vm",
      architecture: "arm64",
      guest_os: "macos",
      artifact_ref: "sonoma-arm64",
      content_digest: digest,
    });
    expect(await f.admin.getDraftVersion(draft.versionId)).toMatchObject({
      artifacts: [
        {
          provider: "tart",
          kind: "vm",
          architecture: "arm64",
          guestOs: "macos",
          artifactRef: "sonoma-arm64",
          digest,
        },
      ],
    });
    expect(
      await f.db.get("SELECT status FROM image_versions WHERE id=?", [
        draft.versionId,
      ]),
    ).toEqual({ status: "draft" });
    await expect(
      f.admin.publishVersion(draft.versionId, 1),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      await f.db.get("SELECT status FROM image_versions WHERE id=?", [
        draft.versionId,
      ]),
    ).toEqual({ status: "draft" });
  });

  const tartModes = it.each(["isolated", "trusted_nat"] as const);
  tartModes("Tart publication: %s", async (networkMode) => {
    const f = await fixture({ tartMode: networkMode });
    const adminId = f.request.requestedBy;
    const management = createManagementService(
      f.db,
      createTicketService({ storage: f.db, now: f.now }),
      f.now,
    );
    const lifecyclePolicy = await management.savePolicy(
      "Synthetic catalog lifecycle",
      adminId,
      randomUUID(),
    );
    const consumer = await management.saveConsumer(
      {
        name: "Synthetic Tart catalog consumer",
        kind: "service",
        role: "consumer",
        status: "active",
        authorization: {
          imageIds: "all",
          nodeIds: "all",
          networkProfileIds: "all",
          storageProfileIds: "all",
        },
        quota: {
          maxQueuedTickets: 5,
          maxActiveTickets: 1,
          maxLeaseTtlSeconds: 900,
          maxLifetimeSeconds: 3600,
          maxResources: {
            cpuMillis: 8000,
            memoryMiB: 16000,
            scratchMiB: 100000,
          },
          defaultExpiryPolicyId: lifecyclePolicy.id,
        },
      },
      adminId,
      randomUUID(),
    );
    const runtimeIdentityId = randomUUID();
    const nativeRuntimeNamespaceId = randomUUID();
    const siblingIdentityId = randomUUID();
    const siblingNamespaceId = randomUUID();
    const templateDigest = `sha256:${"c".repeat(64)}`;
    const templateName = "sonoma-arm64";
    const templateRef = {
      source: "local" as const,
      name: templateName,
      guestOS: "darwin" as const,
      guestArch: "arm64" as const,
      configSha256: "d".repeat(64),
    };
    let freshTemplateDigest = templateDigest;
    let factsNamespaceId = nativeRuntimeNamespaceId;
    let probeError: Error | undefined;
    let factsReads = 0;
    let factsGate: Promise<void> | undefined;
    let factsStarted: (() => void) | undefined;
    let releaseFactsForObservation: (() => void) | undefined;
    const facts: TartFactsForRevision = async ({
      runtimeIdentityId: subject,
    }) => {
      factsReads++;
      factsStarted?.();
      if (factsGate) await factsGate;
      if (subject === runtimeIdentityId && probeError) throw probeError;
      return {
        nativeRuntimeNamespaceId:
          subject === siblingIdentityId ? siblingNamespaceId : factsNamespaceId,
        tartVersion: "2.40.0",
        hostOS: "macos" as const,
        hostArch: "arm64" as const,
        hostCpuCount: 8,
        hostMemoryBytes: 16 * 1024 ** 3,
        templates: [
          {
            templateRef,
            artifactDigest: freshTemplateDigest,
            proofKind: "sealed_local_bundle_v1" as const,
            sealedAt: new Date(f.now()).toISOString(),
          },
        ],
      };
    };
    const admin = createInventoryAdmin(f.db, {
      now: f.now,
      readSecret: async () => "synthetic-runtime-secret",
      tartFactsForRevision: facts,
      dockerFactsForRevision: async () => f.providerEvidence,
    });
    const platformDeny = await f.db.get<{ id: string }>(
      "SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1",
    );
    if (!platformDeny) throw new Error("Missing test platform deny revision");
    const refs = `secret:${"f".repeat(32)}`;
    const runtimeProfile = {
      runtimeAgent: {
        id: randomUUID(),
        baseUrl: "https://tart-agent.synthetic.test",
        tokenSecretRef: refs,
        caSecretRef: refs,
        clientCertSecretRef: refs,
        clientKeySecretRef: refs,
      },
      managementDenyRevisionId: platformDeny.id,
      managementDenyRules: [],
    };
    const discovery = await admin.discoverTart({
      runtimeIdentityId,
      runtimeProfile,
    });
    expect(discovery).toMatchObject({
      state: "succeeded",
      result: {
        duplicateRuntime: false,
      },
    });
    const discoveryResult = discovery.result as {
      connectionId: string;
      connectionRevisionId: string;
    };
    expect(
      await f.db.get<{ runtime_identity_id: string; native_id: string }>(
        "SELECT ri.id AS runtime_identity_id,ri.native_id FROM provider_connections pc JOIN runtime_identities ri ON ri.id=pc.runtime_identity_id WHERE pc.id=?",
        [discoveryResult.connectionId],
      ),
    ).toEqual({
      runtime_identity_id: runtimeIdentityId,
      native_id: nativeRuntimeNamespaceId,
    });
    const machine = await admin.createMachine({
      name: "Synthetic Tart admission host",
      hostOs: "macos",
      architecture: "arm64",
      capacity: { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 0 },
      operatorId: adminId,
    });
    const node = await admin.registerNode({
      name: "Synthetic Tart node",
      machineId: machine.id,
      connectionId: discoveryResult.connectionId,
      operatorId: adminId,
    });
    expect(node).toMatchObject({
      admission: "disabled",
      observedHealth: "unknown",
      capabilities: { verified: false },
    });
    expect(
      await f.db.get<{
        admission: string;
        observed_health: string;
        capabilities_json: string;
      }>(
        "SELECT admission,observed_health,capabilities_json FROM nodes WHERE id=?",
        [node.id],
      ),
    ).toEqual({
      admission: "disabled",
      observed_health: "unknown",
      capabilities_json: "{}",
    });
    await expect(
      admin
        .createMachine({
          name: "Oversized synthetic Tart host",
          hostOs: "macos",
          architecture: "arm64",
          capacity: { cpuMillis: 9000, memoryMiB: 8192, scratchMiB: 0 },
          operatorId: adminId,
        })
        .then((oversized) =>
          admin.registerNode({
            name: "Must not register",
            machineId: oversized.id,
            connectionId: discoveryResult.connectionId,
            operatorId: adminId,
          }),
        ),
    ).rejects.toThrow("authenticated macOS arm64 host capacity facts");

    const configured = await admin.configureTartNodeRuntime({
      nodeId: node.id,
      expectedVersion: 1,
      config: runtimeProfile,
      operatorId: adminId,
      requestId: randomUUID(),
    });
    expect(configured).toMatchObject({
      runtimeConfigured: true,
      admission: "disabled",
      version: 2,
    });
    const draft = await admin.createDraft({
      name: "Synthetic Tart macOS VM",
      version: "1",
      backendKind: "tart",
      kind: "vm",
      architecture: "arm64",
      guestOs: "macos",
      artifactRef: templateName,
      digest: templateDigest,
      minimumResources: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
      bootstrap: {
        mechanism: "tart-guest-bootstrap-v1",
        contractVersion: "1",
        identityReset: true,
      },
      access: {
        accessProtocols: ["ssh"],
        ports: [22],
        account: "workspace",
        allowedSourceCidrs: ["10.0.0.0/8"],
        discovery: "guest_ipv4",
        readiness: "authenticated_ssh",
      },
      authorizedConsumerIds: [consumer.id],
    });
    expect(
      NodeCapabilityAttestationSchema.safeParse({
        backendKind: "tart",
        expectedNamespaceId: runtimeIdentityId,
        expectedTartVersion: "2.40.0",
        templateRef: templateName,
        templateDigest,
        guestOs: "macos",
        architecture: "arm64",
        checkedAt: new Date(f.now()).toISOString(),
      }).success,
    ).toBe(false);
    await expect(
      admin.publishVersion(draft.versionId, 1),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      await admin.scheduleValidation({
        versionId: draft.versionId,
        imageArtifactId: draft.artifactId,
        nodeId: node.id,
        networkProfileId: f.network.id,
        storage: [],
        resources: {
          request: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
          limit: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
          scratchEnforcement: "best_effort",
          isolation: "virtual_machine",
          accelerators: [],
        },
        deadlineSeconds: 1800,
        requestedBy: adminId,
      }),
    ).toMatchObject({ scheduler: "blocked" });

    const scopes = Object.fromEntries(
      [
        "resourceLimits",
        "firewallInput",
        "firewallForward",
        "ipv6",
        "sshBootstrap",
        "cleanupRecovery",
      ]
        .filter(
          (scope) =>
            networkMode === "isolated" ||
            ["resourceLimits", "sshBootstrap", "cleanupRecovery"].includes(
              scope,
            ),
        )
        .map((scope) => [
          scope,
          {
            status: "passed" as const,
            summary: `SYNTHETIC unit fixture only; no host qualification was run (${scope})`,
            evidenceRef: `synthetic-test-only:${scope}`,
          },
        ]),
    );
    const qualification: Parameters<
      AdminService["attestTartNodeCapabilities"]
    >[0] = {
      networkMode,
      backendKind: "tart",
      nodeId: node.id,
      expectedVersion: configured.version,
      expectedNamespaceId: nativeRuntimeNamespaceId,
      expectedTartVersion: "2.40.0",
      templateRef: templateName,
      templateDigest,
      guestOs: "macos",
      architecture: "arm64",
      checkedAt: new Date(f.now()).toISOString(),
      validForSeconds: 3600,
      report: {
        runId: "synthetic-test-only-run",
        sha256: "e".repeat(64),
        scopes,
      },
      networkProfileRevisionIds:
        networkMode === "trusted_nat" ? [] : [f.network.revisionId],
      storageProfileRevisionIds: [],
      operatorId: adminId,
      requestId: randomUUID(),
    };
    await expect(
      admin.attestTartNodeCapabilities({
        ...qualification,
        templateDigest: `sha256:${"0".repeat(64)}`,
      }),
    ).rejects.toThrow("Tart attestation must match");
    if (networkMode === "isolated") {
      const { firewallForward: omitted, ...withoutForward } =
        qualification.report.scopes;
      expect(omitted?.status).toBe("passed");
      await expect(
        admin.attestTartNodeCapabilities({
          ...qualification,
          report: { ...qualification.report, scopes: withoutForward },
        }),
      ).rejects.toThrow("required qualification scopes");
    }
    expect(
      await f.db.get("SELECT admission,version FROM nodes WHERE id=?", [
        node.id,
      ]),
    ).toMatchObject({
      admission: "disabled",
      version: BigInt(configured.version),
    });
    const attestation = await admin.attestTartNodeCapabilities(qualification);
    expect(attestation).toMatchObject({
      admission: "enabled",
      observedHealth: "healthy",
    });

    f.advance(121_000);
    const beforeObservation = await f.db.get<{
      capabilities_json: string;
      observed_at_ms: number | null;
    }>("SELECT capabilities_json,observed_at_ms FROM nodes WHERE id=?", [
      node.id,
    ]);
    const refreshed = await admin.refreshTartObservations();
    expect(refreshed).toMatchObject({
      checked: 1,
      refreshed: 1,
      unhealthy: 0,
    });
    const afterObservation = await f.db.get<{
      capabilities_json: string;
      observed_at_ms: number | null;
      observed_health: string;
    }>(
      "SELECT capabilities_json,observed_at_ms,observed_health FROM nodes WHERE id=?",
      [node.id],
    );
    expect(afterObservation).toMatchObject({
      capabilities_json: beforeObservation?.capabilities_json,
      observed_at_ms: BigInt(f.now()),
      observed_health: "healthy",
    });

    const siblingConnection = await admin.discoverTart({
      runtimeIdentityId: siblingIdentityId,
      runtimeProfile,
    });
    expect(siblingConnection.state).toBe("succeeded");
    const siblingMachine = await admin.createMachine({
      name: "Independent synthetic Tart host",
      hostOs: "macos",
      architecture: "arm64",
      capacity: { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 0 },
      operatorId: adminId,
    });
    const sibling = await admin.registerNode({
      name: "Independent synthetic Tart node",
      machineId: siblingMachine.id,
      connectionId: String(
        (siblingConnection.result as { connectionId: string }).connectionId,
      ),
      operatorId: adminId,
    });
    const siblingConfig = await admin.configureTartNodeRuntime({
      nodeId: sibling.id,
      expectedVersion: 1,
      config: runtimeProfile,
      operatorId: adminId,
      requestId: randomUUID(),
    });
    await admin.attestTartNodeCapabilities({
      ...qualification,
      nodeId: sibling.id,
      expectedVersion: siblingConfig.version,
      expectedNamespaceId: siblingNamespaceId,
      checkedAt: new Date(f.now()).toISOString(),
      requestId: randomUUID(),
    });
    f.advance(46_000);
    const writeError = new Error("synthetic Tart observation write failure");
    const originalRun = f.db.run.bind(f.db);
    const observationWrites = vi
      .spyOn(f.db, "run")
      .mockImplementation((sql, params) =>
        sql.startsWith("UPDATE nodes SET observed_health=?") &&
        params?.[0] === "healthy" &&
        params[4] === node.id
          ? Promise.reject(writeError)
          : originalRun(sql, params),
      );
    try {
      await expect(admin.refreshTartObservations()).rejects.toBe(writeError);
    } finally {
      observationWrites.mockRestore();
    }
    const readObservation = (nodeId: string) =>
      f.db.get("SELECT observed_health,observed_at_ms FROM nodes WHERE id=?", [
        nodeId,
      ]);
    expect(await readObservation(node.id)).toEqual({
      observed_health: "healthy",
      observed_at_ms: afterObservation?.observed_at_ms,
    });
    expect(await readObservation(sibling.id)).toEqual({
      observed_health: "healthy",
      observed_at_ms: BigInt(f.now()),
    });

    probeError = new Error("synthetic Tart facts unavailable");
    expect(await admin.refreshTartObservations()).toMatchObject({
      checked: 1,
      unhealthy: 1,
    });
    expect(await readObservation(node.id)).toEqual({
      observed_health: "degraded",
      observed_at_ms: afterObservation?.observed_at_ms,
    });
    probeError = undefined;
    await f.db.run("UPDATE nodes SET admission='disabled' WHERE id=?", [
      sibling.id,
    ]);

    freshTemplateDigest = `sha256:${"0".repeat(64)}`;
    const mismatch = await admin.refreshTartObservations();
    expect(mismatch).toMatchObject({ checked: 1, unhealthy: 1 });
    const afterMismatch = await f.db.get<{
      capabilities_json: string;
      observed_at_ms: number | null;
      observed_health: string;
    }>(
      "SELECT capabilities_json,observed_at_ms,observed_health FROM nodes WHERE id=?",
      [node.id],
    );
    expect(afterMismatch).toMatchObject({
      capabilities_json: beforeObservation?.capabilities_json,
      observed_at_ms: BigInt(f.now() - 46_000),
      observed_health: "degraded",
    });
    freshTemplateDigest = templateDigest;
    factsNamespaceId = randomUUID();
    const identityMismatch = await admin.refreshTartObservations();
    expect(identityMismatch).toMatchObject({ checked: 1, unhealthy: 1 });
    factsNamespaceId = nativeRuntimeNamespaceId;
    freshTemplateDigest = templateDigest;
    f.advance(46_000);
    const factsGatePromise = new Promise<void>((resolve) => {
      factsGate = new Promise<void>((release) => {
        factsStarted = resolve;
        releaseFactsForObservation = release;
      });
    });
    const pendingRefresh = admin.refreshTartObservations();
    await factsGatePromise;
    await f.db.run("UPDATE nodes SET version=version+1 WHERE id=?", [node.id]);
    factsGate = undefined;
    factsStarted = undefined;
    releaseFactsForObservation?.();
    expect(await pendingRefresh).toMatchObject({
      checked: 1,
      refreshed: 0,
      unhealthy: 0,
    });
    const afterCasRace = await f.db.get<{
      capabilities_json: string;
      observed_at_ms: number | null;
    }>("SELECT capabilities_json,observed_at_ms FROM nodes WHERE id=?", [
      node.id,
    ]);
    expect(afterCasRace).toMatchObject({
      capabilities_json: beforeObservation?.capabilities_json,
      observed_at_ms: afterMismatch?.observed_at_ms,
    });
    const expiredCapabilities = JSON.stringify({
      ...JSON.parse(beforeObservation?.capabilities_json ?? "{}"),
      expiresAt: new Date(f.now() - 1).toISOString(),
    });
    await f.db.run("UPDATE nodes SET capabilities_json=? WHERE id=?", [
      expiredCapabilities,
      node.id,
    ]);
    expect(await admin.refreshTartObservations()).toMatchObject({
      checked: 1,
      expired: 1,
    });
    await f.db.run(
      "UPDATE nodes SET capabilities_json=?,observed_health='healthy',observed_at_ms=? WHERE id=?",
      [beforeObservation?.capabilities_json, f.now(), node.id],
    );

    const secretKeyPath = join(f.dir, "tart-test-master.key");
    await writeFile(secretKeyPath, Buffer.alloc(32, 19), { mode: 0o600 });
    const secretStore = await LocalSecretStore.open(f.dir, secretKeyPath);
    const accessMaterials = new SQLiteAccessMaterialStore(
      f.db,
      secretStore,
      f.now,
    );
    const { publicKey: hostPublicKey, fingerprint: hostKeyFingerprint } =
      createEd25519Fixture();
    const hash = (value: unknown) =>
      createHash("sha256").update(JSON.stringify(value)).digest("hex");
    let vmInspection: TartInspection | undefined;
    let bootstrapIntent: TartGuestBootstrapRequest | undefined;
    let tartNetworkPlan: TartNetworkPlan | undefined;
    let networkCleanupReceipt: TartNetworkCleanupReceipt | undefined;
    let createCount = 0;
    const vmNameFor = (identity: TartAllocationIdentity) =>
      `hitchlet-${createHash("sha256")
        .update(
          JSON.stringify([
            identity.installationId,
            identity.runtimeIdentityId,
            identity.connectionRevisionId,
            identity.allocationId,
            identity.generation,
            identity.purpose,
          ]),
        )
        .digest("hex")
        .slice(0, 32)}`;
    const runtime = {
      async inspect(identity: TartAllocationIdentity): Promise<TartInspection> {
        if (vmInspection?.presence === "present")
          vmInspection = {
            ...vmInspection,
            network: {
              ...vmInspection.network,
              observedAt: new Date(f.now()).toISOString(),
            },
          };
        return structuredClone(
          vmInspection ?? {
            presence: "absent",
            identity,
            inventoryCompleteness: "complete",
          },
        );
      },
      async reconcile(request: TartReconcileRequest): Promise<TartInspection> {
        bootstrapIntent = request.bootstrap ?? bootstrapIntent;
        tartNetworkPlan = request.network;
        if (!vmInspection || vmInspection.presence === "absent") createCount++;
        vmInspection = {
          presence: "present",
          identity: request.identity,
          vmName: vmNameFor(request.identity),
          state: "running",
          resources: request.resources,
          bootstrapStatus: bootstrapIntent ? "pending" : "not_requested",
          network: syntheticTartNetworkObservation(
            request.identity,
            request.network,
            vmNameFor(request.identity),
            f.now(),
          ),
          ...(networkCleanupReceipt ? { networkCleanupReceipt } : {}),
          ipAddress: "192.0.2.44",
        };
        return structuredClone(vmInspection);
      },
      async bootstrapApply(
        identity: TartAllocationIdentity,
        request: TartGuestBootstrapRequest,
      ): Promise<TartInspection> {
        expect(request).toEqual(bootstrapIntent);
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
          observedAt: new Date(f.now()).toISOString(),
        };
        if (!tartNetworkPlan) throw new Error("Tart network plan is missing");
        vmInspection = {
          presence: "present",
          identity,
          vmName: vmNameFor(identity),
          state: "running",
          resources: { cpus: 2, memoryMiB: 2048 },
          bootstrapStatus: "applied",
          network: syntheticTartNetworkObservation(
            identity,
            tartNetworkPlan,
            vmNameFor(identity),
            f.now(),
          ),
          bootstrapReceipt: receipt,
          ipAddress: "192.0.2.44",
        };
        return structuredClone(vmInspection);
      },
      async revokeNetwork(
        identity: TartAllocationIdentity,
        network: TartNetworkPlan,
      ): Promise<TartInspection> {
        if (network.contractHash !== tartNetworkPlan?.contractHash)
          throw new Error("Tart network plan mismatch");
        networkCleanupReceipt =
          networkMode === "trusted_nat"
            ? undefined
            : syntheticTartNetworkCleanup(
                identity,
                network,
                vmNameFor(identity),
                f.now(),
              );
        if (vmInspection?.presence === "present")
          vmInspection = {
            ...vmInspection,
            ...(networkMode === "trusted_nat"
              ? { state: "stopped" as const }
              : {}),
            network: {
              backend: "softnet",
              status: "unknown",
              identity,
              revisionId: network.revisionId,
              contractHash: network.contractHash,
              reason: "synthetic_control_closed",
              observedAt: new Date(f.now()).toISOString(),
            },
            networkCleanupReceipt,
          };
        return structuredClone(
          vmInspection ?? {
            presence: "absent",
            identity,
            inventoryCompleteness: "complete",
            networkCleanupReceipt,
          },
        );
      },
      async destroy(identity: TartAllocationIdentity): Promise<TartInspection> {
        vmInspection = {
          presence: "absent",
          identity,
          inventoryCompleteness: "complete",
          ...(networkCleanupReceipt ? { networkCleanupReceipt } : {}),
        };
        return structuredClone(vmInspection);
      },
    };
    const execution = new TartExecutionProvider({
      now: f.now,
      resolveRuntime: async (plan) => ({
        runtimeIdentityId: plan.identity.runtimeIdentityId,
        connectionRevisionId: plan.identity.connectionRevisionId,
        artifactDigest: plan.artifact.digest,
        template: {
          ...templateRef,
        },
        runtime,
      }),
      resolveCleanupRuntime: async (plan) => ({
        runtimeIdentityId: plan.identity.runtimeIdentityId,
        connectionRevisionId: plan.identity.connectionRevisionId,
        artifactDigest: plan.artifact.digest,
        runtime: {
          inspect: (identity) => runtime.inspect(identity),
          revokeNetwork: (identity, network) =>
            runtime.revokeNetwork(identity, network),
          destroy: (identity) => runtime.destroy(identity),
        },
      }),
      accessMaterials,
      ssh: {
        async verify(input) {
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
    const request = {
      versionId: draft.versionId,
      imageArtifactId: draft.artifactId,
      nodeId: node.id,
      networkProfileId: f.network.id,
      storage: [],
      resources: {
        request: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
        limit: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
        scratchEnforcement: "best_effort" as const,
        isolation: "virtual_machine" as const,
        accelerators: [],
      },
      deadlineSeconds: 1800,
      requestedBy: adminId,
    };
    const validation = await admin.scheduleValidation(request);
    expect(validation).toMatchObject({
      scheduler: "queued",
      state: "queued",
    });
    expect(validation.operationId).toBeTruthy();
    expect(await f.worker(execution).run(validation.operationId!)).toBe(true);
    expect(createCount).toBe(1);
    expect(tartNetworkPlan).toMatchObject({
      mode: networkMode === "trusted_nat" ? "trusted_nat" : "isolated_vm",
      enforcement: networkMode === "trusted_nat" ? "tart_nat" : "tart_agent",
      accessPorts: [22],
    });
    expect(tartNetworkPlan?.accessSourceCidrs.length).toBeGreaterThan(0);
    const cleanupOperation = await f.db.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [validation.allocationId],
    );
    expect(cleanupOperation).toBeTruthy();
    expect(await f.worker(execution).run(cleanupOperation!.id)).toBe(true);
    expect(await admin.getValidation(validation.validationId)).toMatchObject({
      state: "succeeded",
      cleanupStatus: "complete",
      testOutcome: "passed",
    });
    expect(vmInspection).toMatchObject({ presence: "absent" });

    const beforePublicationFactsReads = factsReads;
    freshTemplateDigest = `sha256:${"0".repeat(64)}`;
    const tartVersionEntity = async () =>
      Number(
        (await f.db.get<{ entity_version: bigint }>(
          "SELECT entity_version FROM image_versions WHERE id=?",
          [draft.versionId],
        ))!.entity_version,
      );
    await expect(
      admin.publishVersion(draft.versionId, await tartVersionEntity()),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(factsReads).toBeGreaterThan(beforePublicationFactsReads);
    expect(
      await f.db.get<{ status: string }>(
        "SELECT status FROM image_versions WHERE id=?",
        [draft.versionId],
      ),
    ).toEqual({ status: "validating" });
    freshTemplateDigest = templateDigest;
    const published = await admin.publishVersion(
      draft.versionId,
      await tartVersionEntity(),
    );
    expect(published.status).toBe("published");
    const catalog = await management.catalog(consumer.id);
    expect(catalog.versions).toEqual([
      expect.objectContaining({
        id: draft.versionId,
        platforms: [
          expect.objectContaining({
            kind: "vm",
            architecture: "arm64",
            guestOs: "macos",
            artifactId: draft.artifactId,
          }),
        ],
      }),
    ]);
  });
});

describe("publication commit fences and grant revocation", () => {
  it("records persistent references without ever sending them to destroy during cleanup", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    await f.worker().run(run.operationId);
    const inspect = f.simulator.inspect.bind(f.simulator);
    vi.spyOn(f.simulator, "inspect").mockImplementation(async (plan) => {
      const result = await inspect(plan);
      if (result.presence !== "present") return result;
      return {
        ...result,
        evidence: {
          ...result.evidence,
          objects: [
            ...result.evidence.objects,
            {
              ...result.evidence.objects[0]!,
              id: "persistent-source-reference",
              kind: "storage_reference" as const,
              ownership: "reference" as const,
              referenceKey: "approved-persistent-source",
            },
          ],
        },
      };
    });
    const destroy = f.simulator.destroy.bind(f.simulator);
    const deletion = vi
      .spyOn(f.simulator, "destroy")
      .mockImplementation(async (plan, resource) => {
        expect(resource.ownership).toBe("owned");
        await destroy(plan, resource);
      });
    await f.worker().run(await f.cleanupId());
    expect(deletion).toHaveBeenCalled();
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      state: "succeeded",
      cleanupStatus: "complete",
    });
    expect(
      await f.db.get(
        "SELECT ownership,cleanup_policy FROM managed_resources WHERE provider_id='persistent-source-reference'",
      ),
    ).toEqual({ ownership: "reference", cleanup_policy: "keep" });
  });
  it.each([
    "capability timestamp passes",
    "validation report ages",
    "storage grant is revoked",
  ])(
    "rechecks publication when the %s during the runtime probe",
    async (scenario) => {
      const f = await fixture();
      const storage = await f.admin.createProfile("storage", {
        name: "NAS evidence",
        protocol: "nfs",
        config: {
          sourceRef: "/approved-nas",
          allowedSubpaths: ["workspace"],
          allowedModes: ["read_only"],
        },
        authorizedConsumerIds: [f.request.requestedBy],
      });
      await f.db.run(
        "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.verifiedStorageProfileRevisionIds',json_array(?)) WHERE id=?",
        [storage.revisionId, f.node.id],
      );
      const run = await f.admin.scheduleValidation({
        ...f.request,
        storage: [
          {
            storageProfileId: storage.id,
            authorizedSubpath: "workspace",
            mountPath: "/mnt/persist",
            mode: "read_only",
          },
        ],
      });
      Object.assign(f.simulator, {
        resolveMounts: async (plan: ProvisionPlan) => plan.resolved.mounts,
      });
      expect(run).toMatchObject({
        scheduler: "queued",
        operationId: expect.any(String),
      });
      await f.worker().run(run.operationId);
      expect(await f.admin.getValidation(run.validationId)).toMatchObject({
        state: "releasing",
      });
      expect(
        await f.db.get(
          "SELECT json_extract(config_json,'$.executionMode') AS mode FROM nodes WHERE id=?",
          [f.node.id],
        ),
      ).toEqual({ mode: "docker" });
      await f.worker().run(await f.cleanupId());
      const store = new SQLiteImagePublicationStore(f.db, f.now);
      let probes = 0;
      const probe = async () => {
        probes++;
        if (scenario === "storage grant is revoked")
          await f.admin.revokeGrants(
            {
              profileKind: "storage",
              profileRevisionId: storage.revisionId,
              expectedProfileVersion: 1,
              reason: "probe race",
            },
            f.request.requestedBy,
            "probe-race",
          );
        else if (scenario === "capability timestamp passes") {
          const row = await f.db.get<{ capabilities_json: string }>(
            "SELECT capabilities_json FROM nodes WHERE id=?",
            [f.node.id],
          );
          // Cross the declared timestamp with all observed capabilities intact.
          const before = JSON.parse(row!.capabilities_json);
          expect(validAttestedCapability(before)).toBe(true);
          const expiresAt = Date.parse(before.expiresAt);
          expect(expiresAt).toBeGreaterThan(f.now());
          f.advance(expiresAt - f.now() + 1);
          expect(f.now()).toBeGreaterThan(expiresAt);
        } else {
          const row = await f.db.get<{ evidence_expires_at_ms: bigint }>(
            "SELECT evidence_expires_at_ms FROM image_validations WHERE id=?",
            [run.validationId],
          );
          // Portainer reports retain their validity while the configuration matches.
          expect(row!.evidence_expires_at_ms).toBeNull();
          f.advance(86_400_000);
        }
        return true;
      };
      const publication = new ImagePublicationService(
        store,
        probe,
        f.now,
      ).publish(f.draft.versionId, await f.version());
      if (scenario === "storage grant is revoked")
        await expect(publication).rejects.toMatchObject({
          code: "STORAGE_CAS_FAILED",
        });
      else
        await expect(publication).resolves.toMatchObject({
          status: "published",
        });
      expect(probes).toBe(1);
      const storedStatus = await f.db.get<{ status: string }>(
        "SELECT status FROM image_versions WHERE id=?",
        [f.draft.versionId],
      );
      if (scenario === "storage grant is revoked")
        expect(storedStatus!.status).not.toBe("published");
      else expect(storedStatus).toEqual({ status: "published" });
      if (scenario === "storage grant is revoked") {
        const retryProbe = vi.fn(async () => true);
        expect(
          await new ImagePublicationService(store, retryProbe, f.now).publish(
            f.draft.versionId,
            await f.version(),
          ),
        ).toBeUndefined();
        expect(retryProbe).not.toHaveBeenCalled();
      }
    },
  );
  it.each(["queued", "running", "releasing"])(
    "revokes %s validation, preserves claims while paused and resumes cleanup after restart",
    async (phase) => {
      const f = await fixture({ blocked: phase === "queued" });
      const run = await f.admin.scheduleValidation(f.request);
      if (phase === "releasing") await f.worker().run(run.operationId);
      const request = {
        profileKind: "network" as const,
        profileRevisionId: f.network.revisionId,
        expectedProfileVersion: 1,
        reason: "validation authorization revoked",
      };
      const before = await f.db.get("SELECT count(*) n FROM operations");
      expect(await f.admin.previewGrantRevocation(request)).toMatchObject({
        affectedValidationIds: [run.validationId],
        canRevoke: true,
      });
      expect(await f.db.get("SELECT count(*) n FROM operations")).toEqual(
        before,
      );
      await f.db.run(
        "UPDATE system_maintenance SET paused=1 WHERE singleton=1",
      );
      await f.admin.revokeGrants(
        request,
        f.request.requestedBy,
        "validation-revoke",
      );
      if (phase !== "queued") {
        expect((await f.claim())!.state).not.toBe("released");
        await f.db.run(
          "UPDATE installations SET controller_epoch=2 WHERE singleton=1",
        );
        await f.worker(f.simulator, 2).reconcileBeforeScheduling();
        expect(await f.claim()).toEqual({ state: "released" });
      }
      expect(await f.admin.getValidation(run.validationId)).toMatchObject({
        state: "cancelled",
        cleanupStatus: "complete",
        checks: { terminationReason: "PROFILE_GRANT_REVOKED" },
      });
      await expect(f.admin.scheduleValidation(f.request)).rejects.toBeDefined();
    },
  );
});

describe("shared durable validation lifecycle (simulated execution; no hardware claim)", () => {
  it("rejects a new validation on a disabled backend before creating capacity or allocation rows", async () => {
    const f = await fixture({ enabledExecutionMode: "disabled" });

    await expect(f.admin.scheduleValidation(f.request)).rejects.toThrow(
      "Node execution mode is disabled for new validation work",
    );
    expect(
      Number(
        (await f.db.get<{ n: bigint }>("SELECT count(*) n FROM allocations"))!
          .n,
      ),
    ).toBe(0);
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(0);
  });

  it("does not reserve a blocked validation retry after its backend is disabled", async () => {
    const f = await fixture({ capacity: 500 });
    const scheduled = await f.admin.scheduleValidation(f.request);
    expect(scheduled.scheduler).toBe("blocked");
    await f.db.run(
      "UPDATE capacity_pools SET total_cpu_millis=4000,version=version+1",
    );
    const disabledWorker = createOperationWorker({
      createCalls: new AllocationCreateCalls(),
      storage: f.db,
      execution: f.simulator,
      installationId: f.installationId,
      controllerEpoch: 1,
      enabledExecutionMode: "disabled",
      now: f.now,
    });

    await disabledWorker.reconcileScheduledWork();

    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(0);
    expect(
      Number(
        (await f.db.get<{ n: bigint }>("SELECT count(*) n FROM allocations"))!
          .n,
      ),
    ).toBe(0);
  });

  it("applies the same attended Machine ceiling to internal validations and never releases previous claims on policy reduction", async () => {
    const f = await fixture();
    const first = await f.admin.scheduleValidation(f.request);
    expect(first.scheduler).toBe("queued");
    const machine = (await f.admin.machineDependencies())[0]!;
    const policy = {
      ...machine.budget,
      maximum: { cpuMillis: 100, memoryMiB: 100, scratchMiB: 0 },
    };
    await f.admin.updateBudget({
      machineId: f.machine.id,
      expectedVersion: machine.version,
      budget: policy,
      systemReserve: machine.systemReserve,
      operatorId: f.request.requestedBy,
      requestId: randomUUID(),
    });
    const second = await f.admin.scheduleValidation(f.request);
    expect(second.scheduler).toBe("blocked");
    expect(
      Number(
        (await f.db.get<{ n: bigint }>(
          "SELECT count(*) n FROM capacity_claims WHERE state<>'released'",
        ))!.n,
      ),
    ).toBe(1);
    expect(await f.claim()).toMatchObject({ state: "reserved" });
  });
  it("rolls a validation reservation back when policy changes after its human-use read but before the transaction", async () => {
    const f = await fixture(),
      machine = (await f.admin.machineDependencies())[0]!;
    const original = f.db.batchTransaction.bind(f.db);
    let changed = false;
    vi.spyOn(f.db, "batchTransaction").mockImplementation(
      async (statements) => {
        if (
          !changed &&
          statements.some((s) => s.sql.startsWith("INSERT INTO allocations"))
        ) {
          changed = true;
          await f.admin.updateBudget({
            machineId: f.machine.id,
            expectedVersion: machine.version,
            systemReserve: machine.systemReserve,
            budget: {
              ...machine.budget,
              maximum: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
            },
            operatorId: f.request.requestedBy,
            requestId: randomUUID(),
          });
        }
        return original(statements);
      },
    );
    const run = await f.admin.scheduleValidation(f.request);
    expect(changed).toBe(true);
    expect(run.scheduler).toBe("blocked");
    expect(
      await f.db.get("SELECT id FROM allocations WHERE image_validation_id=?", [
        run.validationId,
      ]),
    ).toBeUndefined();
    expect(await f.claim()).toBeUndefined();
  });
  it("renews the bounded worker lease through slow readiness without extending the frozen deadline", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    const deadline = await f.db.get(
      "SELECT deadline_ms FROM operations WHERE id=?",
      [run.operationId],
    );
    const realReady = f.simulator.ready.bind(f.simulator);
    f.simulator.ready = async (...args) => {
      for (let i = 0; i < 4; i++) {
        f.advance(10_000);
        await f.db.run("UPDATE system_maintenance SET runtime_disks_json=?", [
          JSON.stringify({
            [f.node.id]: {
              nodeId: f.node.id,
              state: "healthy",
              availableMiB: 100000,
              reserveMiB: 128,
              observedAtMs: f.now(),
            },
          }),
        ]);
        await vi.advanceTimersByTimeAsync(10_000);
        const lock = await f.db.get<{ locked_until_ms: bigint }>(
          "SELECT locked_until_ms FROM operations WHERE id=?",
          [run.operationId],
        );
        expect(Number(lock!.locked_until_ms)).toBeGreaterThan(f.now());
      }
      return realReady(...args);
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await f.worker().run(run.operationId);
    } finally {
      vi.useRealTimers();
    }
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      state: "releasing",
    });
    expect(
      await f.db.get("SELECT deadline_ms FROM operations WHERE id=?", [
        run.operationId,
      ]),
    ).toEqual(deadline);
  });

  it.each(["cancel", "profile revoke", "deadline", "epoch"] as const)(
    "refuses late readiness after %s even while renewing the worker lease",
    async (reason) => {
      const f = await fixture();
      const run = await f.admin.scheduleValidation(f.request);
      const realReady = f.simulator.ready.bind(f.simulator);
      f.simulator.ready = async (...args) => {
        const receipt = await realReady(...args);
        if (reason === "cancel")
          await f.admin.cancelValidation(run.validationId);
        else if (reason === "profile revoke")
          await f.admin.revokeGrants(
            {
              profileKind: "network",
              profileRevisionId: f.network.revisionId,
              expectedProfileVersion: 1,
              reason:
                "Authorization revoked while ready acknowledgement was in flight",
            },
            f.request.requestedBy,
            "late-ready-revocation",
          );
        else if (reason === "deadline") f.advance(1_800_001);
        else
          await f.db.run(
            "UPDATE installations SET controller_epoch=controller_epoch+1",
          );
        return receipt;
      };
      // An epoch change rejects the old owner's defer as well; no ready transaction can commit.
      if (reason === "epoch")
        await expect(f.worker().run(run.operationId)).rejects.toMatchObject({
          code: "STORAGE_CAS_FAILED",
        });
      else await f.worker().run(run.operationId);
      expect((await f.admin.getValidation(run.validationId)).state).not.toBe(
        "succeeded",
      );
      expect(
        await f.db.get(
          "SELECT state FROM capacity_claims WHERE allocation_id=?",
          [run.allocationId],
        ),
      ).toEqual({ state: "reserved" });
      expect(
        await f.db.get("SELECT state FROM operations WHERE id=?", [
          run.operationId,
        ]),
      ).not.toEqual({ state: "succeeded" });
    },
  );

  it("stores immutable tested evidence before cleanup, retains capacity on deletion failure, resumes after epoch restart, then publishes and moves an alias", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    expect(run.scheduler).toBe("queued");
    await expect(
      f.db.run("UPDATE operations SET intent_json='{}' WHERE id=?", [
        run.operationId!,
      ]),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    expect(await f.db.get("SELECT count(*) AS n FROM tickets")).toEqual({
      n: 0n,
    });
    expect(await f.db.get("SELECT count(*) AS n FROM leases")).toEqual({
      n: 0n,
    });
    await f.worker().run(run.operationId!);
    const tested = await f.admin.getValidation(run.validationId);
    expect(tested).toMatchObject({
      state: "releasing",
      testOutcome: "pending",
      cleanupStatus: "running",
      finishedAtMs: null,
    });
    expect(tested!.checks.testedEvidence).toMatchObject({
      source: "provider_execution",
    });
    await expect(
      f.db.run(
        "UPDATE image_validations SET checks_json=json_set(checks_json,'$.testedEvidence',json('{}')) WHERE id=?",
        [run.validationId],
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    await expect(
      f.admin.publishVersion(f.draft.versionId, await f.version()),
    ).rejects.toMatchObject({ code: "conflict" });
    await f
      .worker(
        new PersistentSimulator(join(f.dir, "external"), "delete_failure"),
      )
      .run(await f.cleanupId());
    expect(await f.claim()).toEqual({ state: "committed" });
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      state: "releasing",
      cleanupStatus: "blocked",
    });
    await f.db.run(
      "UPDATE installations SET controller_epoch=2 WHERE singleton=1",
    );
    f.advance(5_000);
    expect(await f.worker(f.simulator, 1).reconcile()).toBe(0);
    await f.worker(f.simulator, 2).reconcileBeforeScheduling();
    expect(await f.claim()).toEqual({ state: "released" });
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      state: "succeeded",
      testOutcome: "passed",
      cleanupStatus: "complete",
    });
    await f.db.run("UPDATE nodes SET admission='disabled' WHERE id=?", [
      f.node.id,
    ]);
    await expect(
      f.admin.publishVersion(f.draft.versionId, await f.version()),
    ).rejects.toMatchObject({ code: "conflict" });
    await f.db.run("UPDATE nodes SET admission='enabled' WHERE id=?", [
      f.node.id,
    ]);
    const published = await f.admin.publishVersion(
      f.draft.versionId,
      await f.version(),
    );
    expect(published.status).toBe("published");
    const alias = await f.admin.moveImageAlias(
      f.draft.imageId,
      "stable",
      f.draft.versionId,
      0,
    );
    expect(alias.version).toBe(1);
    await expect(
      f.admin.moveImageAlias(f.draft.imageId, "stable", f.draft.versionId, 0),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    await expect(
      f.db.run(
        "UPDATE image_validations SET test_outcome='failed' WHERE id=?",
        [run.validationId],
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    const count = await f.db.get(
      "SELECT count(*) n FROM capacity_claims WHERE state='released'",
    );
    await f.worker(f.simulator, 2).reconcileBeforeScheduling();
    expect(
      await f.db.get(
        "SELECT count(*) n FROM capacity_claims WHERE state='released'",
      ),
    ).toEqual(count);
  });

  it("keeps a completed report usable after a later reservation only advances Node version", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    await f.worker().run(run.operationId);
    await f.worker().run(await f.cleanupId());
    // Tenant/validation reservation uses this same node CAS counter without changing execution facts.
    await f.db.run("UPDATE nodes SET version=version+1 WHERE id=?", [
      f.node.id,
    ]);
    await expect(
      f.admin.publishVersion(f.draft.versionId, await f.version()),
    ).resolves.toMatchObject({ status: "published" });
  });
  it.each([
    [
      "capabilities",
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.cpuHardLimit','unverified'),version=version+1 WHERE id=?",
    ],
    [
      "runtime configuration",
      "UPDATE nodes SET config_json=json_set(config_json,'$.runtimeProfile.accessHost','10.0.0.99'),version=version+1 WHERE id=?",
    ],
  ])("rejects changed node %s after a completed report", async (_name, sql) => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    await f.worker().run(run.operationId);
    await f.worker().run(await f.cleanupId());
    await f.db.run(sql!, [f.node.id]);
    await expect(
      f.admin.publishVersion(f.draft.versionId, await f.version()),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("retains publication CAS when a reservation races the live runtime probe, then retries without revalidation", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    await f.worker().run(run.operationId);
    await f.worker().run(await f.cleanupId());
    const store = new SQLiteImagePublicationStore(f.db, f.now);
    await expect(
      new ImagePublicationService(
        store,
        async () => {
          await f.db.run("UPDATE nodes SET version=version+1 WHERE id=?", [
            f.node.id,
          ]);
          return true;
        },
        f.now,
      ).publish(f.draft.versionId, await f.version()),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
    await expect(
      new ImagePublicationService(store, async () => true, f.now).publish(
        f.draft.versionId,
        await f.version(),
      ),
    ).resolves.toMatchObject({ status: "published" });
  });
  it.each([
    "create_receipt_lost",
    "create_response_lost",
    "create_after_first_object",
  ] as const)(
    "recovers %s using the same frozen plan and operation",
    async (fault) => {
      const f = await fixture();
      const run = await f.admin.scheduleValidation(f.request);
      await f
        .worker(new PersistentSimulator(join(f.dir, "external"), fault))
        .run(run.operationId!);
      f.advance(5_000);
      await f.worker().reconcileBeforeScheduling();
      expect(await f.admin.getValidation(run.validationId)).toMatchObject({
        state: "releasing",
        testOutcome: "pending",
      });
      await f.worker().reconcileBeforeScheduling();
      expect(await f.admin.getValidation(run.validationId)).toMatchObject({
        state: "succeeded",
        cleanupStatus: "complete",
      });
      expect(
        await f.db.get(
          "SELECT count(*) n FROM operations WHERE kind='allocation.provision'",
        ),
      ).toEqual({ n: 1n });
    },
  );

  it("retries a blocked run under its original profile and deadline and records expiry without any Ticket", async () => {
    const f = await fixture({ blocked: true });
    const run = await f.admin.scheduleValidation(f.request);
    expect(run.scheduler).toBe("blocked");
    const before = await f.admin.getValidation(run.validationId);
    await f.attest();
    await f.admin.newProfileRevision("network", f.network.id, 1, {
      config: {
        allowedEgress: [],
        allowedIngressSourceCidrs: ["192.0.2.0/24"],
        ipv6: "disabled",
      },
    });
    await f.worker().reconcileBeforeScheduling();
    const after = await f.admin.getValidation(run.validationId);
    expect(after!.acceptedContract).toEqual(before!.acceptedContract);
    expect(after!.deadlineMs).toBe(before!.deadlineMs);
    expect(after).toMatchObject({ state: "releasing", testOutcome: "pending" });
    await f.worker().reconcileBeforeScheduling();
    await expect(
      f.admin.publishVersion(f.draft.versionId, await f.version()),
    ).rejects.toMatchObject({ code: "conflict" });
    const blocked = await f.admin.scheduleValidation({
      ...f.request,
      deadlineSeconds: 1,
    });
    f.advance(1_000);
    await f.worker().reconcileBeforeScheduling();
    expect(await f.admin.getValidation(blocked.validationId)).toMatchObject({
      state: "failed",
      cleanupStatus: "complete",
    });
  });

  it("cancels partial creation, rejects stale ready and unknown absence, and cleans after the original deadline even with Node disabled", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation({
      ...f.request,
      deadlineSeconds: 1,
    });
    await f
      .worker(
        new PersistentSimulator(
          join(f.dir, "external"),
          "create_after_first_object",
        ),
      )
      .run(run.operationId!);
    await f.admin.cancelValidation(run.validationId);
    await f.db.run("UPDATE nodes SET admission='disabled' WHERE id=?", [
      f.node.id,
    ]);
    f.advance(30_000);
    await f
      .worker(new PersistentSimulator(join(f.dir, "external"), "wrong_runtime"))
      .run(await f.cleanupId());
    expect(await f.claim()).toEqual({ state: "reserved" });
    const unknown = await f.admin.getValidation(run.validationId);
    expect(unknown).toMatchObject({
      state: "releasing",
      cleanupStatus: "blocked",
    });
    f.advance(5_000);
    await f.worker().reconcileBeforeScheduling();
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      state: "cancelled",
      testOutcome: "failed",
      cleanupStatus: "complete",
    });
    expect(await f.claim()).toEqual({ state: "released" });
  });

  it("uses an explicitly shared controller guard for concurrent late create and cleanup calls", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execution: ExecutionPort = {
      inspect: (p) => f.simulator.inspect(p),
      ready: (p, i) => f.simulator.ready(p, i),
      revokeStop: (p) => f.simulator.revokeStop(p),
      destroy: (p, r) => f.simulator.destroy(p, r),
      create: async (p, j) => {
        entered();
        await held;
        return f.simulator.create(p, j);
      },
    };
    const pending = f.worker(execution).run(run.operationId!);
    await started;
    await f.admin.cancelValidation(run.validationId);
    f.advance(31_000);
    await f.worker().run(await f.cleanupId());
    expect(await f.claim()).toEqual({ state: "reserved" });
    release();
    await pending;
    f.advance(5_000);
    await f.worker().reconcileBeforeScheduling();
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      state: "cancelled",
      cleanupStatus: "complete",
    });
    expect(await f.claim()).toEqual({ state: "released" });
  });

  it("recovers from a killed controller in fresh processes using the durable lease and epoch, without a shared guard", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    await f.db.close();
    const base = {
      dir: f.dir,
      installationId: f.installationId,
      operationId: run.operationId,
      validationId: run.validationId,
    };
    const original = await controllerProcess(
      { ...base, mode: "hold-create", epoch: 1, now: f.now() },
      "held",
    );
    expect(original.message.snapshot!.op.state).toBe("running");
    const lockedUntil = Number(original.message.snapshot!.op.locked_until_ms);
    expect(lockedUntil).toBeGreaterThanOrEqual(f.now() + 30_000);
    await original.kill();

    const before = await controllerProcess(
      {
        ...base,
        mode: "before-expiry",
        epoch: 2,
        now: lockedUntil - 29_000,
        snapshot: original.message.snapshot,
      },
      "done",
    );
    await before.exited;
    expect(before.message.report).toMatchObject({
      state: "releasing",
      testOutcome: "failed",
      cleanupStatus: "blocked",
    });
    expect(before.message.report!.checks).not.toHaveProperty("testedEvidence");
    expect(before.message.claim).toEqual({ state: "reserved" });
    expect(JSON.parse(before.message.cleanup!.result_json)).toMatchObject({
      diagnostic: "create_worker_lease_active",
    });
    expect(before.message.lateReadyCode).toBe("STORAGE_CAS_FAILED");
    expect(before.message.createCount).toBe(0);

    const stale = await controllerProcess(
      { ...base, mode: "stale-epoch", epoch: 1, now: lockedUntil + 1_000 },
      "done",
    );
    await stale.exited;
    expect(stale.message.claimed).toBe(false);
    expect(stale.message.createCount).toBe(0);
    expect(stale.message.claim).toEqual({ state: "reserved" });

    const recovered = await controllerProcess(
      { ...base, mode: "recover", epoch: 3, now: lockedUntil + 1_000 },
      "done",
    );
    await recovered.exited;
    expect(recovered.message.report).toMatchObject({
      state: "cancelled",
      testOutcome: "failed",
      cleanupStatus: "complete",
    });
    expect(recovered.message.claim).toEqual({ state: "released" });
    expect(recovered.message.createCount).toBe(0);
  }, 20_000);

  it("retains capacity for a historical attempted Portainer operation without a create journal marker", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    await f.db.run(
      "UPDATE operations SET attempt_count=1,state='unknown',result_json='{}' WHERE id=?",
      [run.operationId],
    );
    expect(await f.worker().run(run.operationId)).toBe(true);
    const op = await f.db.get<{ result_json: string }>(
      "SELECT result_json FROM operations WHERE id=?",
      [run.operationId],
    );
    expect(JSON.parse(op!.result_json)).toMatchObject({
      diagnostic: "untracked_create_outcome_unknown",
    });
    await f.admin.cancelValidation(run.validationId);
    f.advance(5000);
    await f.worker().reconcileBeforeScheduling();
    expect(
      await f.db.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [run.allocationId],
      ),
    ).toEqual({ state: "reserved" });
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      cleanupStatus: "blocked",
    });
  });
  it("keeps an unresolved create intent across clean processes and empty inventories, refuses resend, then adopts and cleans a late native object", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    await f.db.close();
    const base = {
      dir: f.dir,
      installationId: f.installationId,
      operationId: run.operationId,
      validationId: run.validationId,
      effectName: `pending-network-${run.allocationId}`,
    };
    const original = await controllerProcess(
      { ...base, mode: "hold-effect", epoch: 1, now: f.now() },
      "held",
    );
    const originalResult = JSON.parse(
      String(original.message.snapshot!.op.result_json),
    );
    expect(originalResult.createJournalVersion).toBe(1);
    const originalEffect = originalResult.createEffects.network_policy;
    expect(originalEffect).toMatchObject({
      kind: "network_policy",
      name: base.effectName,
      state: "unknown",
      requestHash: "a".repeat(64),
    });
    await original.kill();

    const retried = await controllerProcess(
      { ...base, mode: "unknown-retry", epoch: 2, now: f.now() + 31_000 },
      "done",
    );
    await retried.exited;
    expect(retried.message.sendCount).toBe(0);
    expect(retried.message.claim).toEqual({ state: "reserved" });
    expect(
      JSON.parse(retried.message.effectResultJson!).createEffects
        .network_policy,
    ).toEqual(originalEffect);

    const empty = await controllerProcess(
      { ...base, mode: "unknown-empty", epoch: 3, now: f.now() + 36_000 },
      "done",
    );
    await empty.exited;
    expect(empty.message.claim).toEqual({ state: "reserved" });
    expect(empty.message.report).toMatchObject({
      state: "releasing",
      cleanupStatus: "blocked",
    });
    expect(JSON.parse(empty.message.cleanup!.result_json)).toMatchObject({
      diagnostic: "create_effect_outcome_unknown",
    });
    expect(
      JSON.parse(empty.message.effectResultJson!).createEffects.network_policy
        .state,
    ).toBe("unknown");

    const late = await controllerProcess(
      {
        ...base,
        mode: "materialize-effect",
        epoch: 4,
        now: f.now() + 41_000,
        effectPlan: original.message.effectPlan,
      },
      "done",
    );
    await late.exited;
    expect(late.message.createCount).toBe(0);
    expect(late.message.sendCount).toBe(0);
    expect(late.message.report).toMatchObject({
      state: "cancelled",
      cleanupStatus: "complete",
    });
    expect(late.message.claim).toEqual({ state: "released" });
    expect(
      JSON.parse(late.message.effectResultJson!).createEffects.network_policy,
    ).toMatchObject({
      name: base.effectName,
      state: "observed",
      requestHash: "a".repeat(64),
    });
  }, 20_000);

  it("rejects unavailable mount grants and never treats a manual capability attestation as an image validation report", async () => {
    const f = await fixture();
    await expect(
      f.admin.publishVersion(f.draft.versionId, await f.version()),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      f.admin.scheduleValidation({
        ...f.request,
        storage: [
          {
            storageProfileId: randomUUID(),
            authorizedSubpath: "input",
            mountPath: "/input",
            mode: "read_only",
          },
        ],
      }),
    ).rejects.toThrow("Storage profile unavailable");
    expect(await f.db.get("SELECT count(*) n FROM image_validations")).toEqual({
      n: 0n,
    });
  });
  it.each([
    [
      "artifact digest",
      "UPDATE image_artifacts SET content_digest='sha256:'||? WHERE id=?",
      "2".repeat(64),
    ],
    [
      "bootstrap contract",
      "UPDATE image_artifacts SET requirements_json=json_set(requirements_json,'$.bootstrap.contractVersion',?) WHERE id=?",
      "2",
    ],
    [
      "access contract",
      "UPDATE image_artifacts SET access_recipe_json=json_set(access_recipe_json,'$.account',?) WHERE id=?",
      "other",
    ],
    [
      "minimum resources",
      "UPDATE image_artifacts SET minimum_cpu_millis=? WHERE id=?",
      200,
    ],
  ])(
    "rejects a completed report after %s changes",
    async (_name, sql, value) => {
      const f = await fixture();
      const run = await f.admin.scheduleValidation(f.request);
      await f.worker().run(run.operationId!);
      await f.worker().run(await f.cleanupId());
      await f.db.run(String(sql), [value!, f.draft.artifactId]);
      await expect(
        f.admin.publishVersion(f.draft.versionId, await f.version()),
      ).rejects.toMatchObject({ code: "conflict" });
    },
  );

  it.each(["ssh", "device"] as const)(
    "rechecks live Docker evidence through %s before publishing a completed report",
    async (transport) => {
      const f = await fixture({ dockerTransport: transport });
      const run = await f.admin.scheduleValidation(f.request);
      await f.worker().run(run.operationId);
      await f.worker().run(await f.cleanupId());
      const expected = await f.version();
      const original = f.providerEvidence.dockerVersion;
      f.providerEvidence.dockerVersion = "upgraded-with-same-engine";
      await expect(
        f.admin.publishVersion(f.draft.versionId, expected),
      ).rejects.toMatchObject({ code: "conflict" });
      f.providerEvidence.dockerVersion = original;
      f.providerEvidence.transport = transport === "ssh" ? "device" : "ssh";
      await expect(
        f.admin.publishVersion(f.draft.versionId, expected),
      ).rejects.toMatchObject({ code: "conflict" });
      f.providerEvidence.transport = transport;
      await expect(
        f.admin.publishVersion(f.draft.versionId, expected),
      ).resolves.toMatchObject({ status: "published" });
    },
  );

  it("requires reports for every artifact and rechecks the expected image entity version", async () => {
    const f = await fixture();
    await f.admin.addDraftArtifact(f.draft.versionId, {
      architecture: "arm64",
      artifactRef: `docker.io/example/node@sha256:${"2".repeat(64)}`,
      digest: `sha256:${"2".repeat(64)}`,
      minimumResources: { cpuMillis: 100, memoryMiB: 128, scratchMiB: 0 },
      requirements: {
        bootstrap: {
          mechanism: "hitchlet-node-ssh-v1",
          contractVersion: "1",
          identityReset: true,
        },
      },
      access: {
        accessProtocols: ["ssh"],
        ports: [22],
        account: "workspace",
        allowedSourceCidrs: ["10.0.0.0/8"],
        discovery: "docker-published-port",
        readiness: "ssh-public-key-authenticated-fingerprint",
      },
    });
    const run = await f.admin.scheduleValidation(f.request);
    await f.worker().run(run.operationId!);
    await f.worker().run(await f.cleanupId());
    await expect(
      f.admin.publishVersion(f.draft.versionId, await f.version()),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      f.admin.publishVersion(f.draft.versionId, 1),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
  });

  it("serves schema-validated query, publish CAS and alias routes through the management API", async () => {
    const f = await fixture();
    const token = `hcl_${"f".repeat(43)}`;
    await f.db.run(
      "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
      [
        randomUUID(),
        f.request.requestedBy,
        token.slice(0, 12),
        createHash("sha256").update(token).digest("hex"),
        JSON.stringify([
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ]),
        f.now(),
      ],
    );
    const keyFile = join(f.dir, "fixture-master-key");
    await writeFile(keyFile, Buffer.alloc(32, 1));
    const secrets = await LocalSecretStore.open(f.dir, keyFile);
    vi.spyOn(secrets, "get").mockResolvedValue("test secret");
    const probe = vi
      .spyOn(DockerSshConnections.prototype, "probe")
      .mockImplementation(async () => f.providerEvidence);
    cleanup.push(async () => {
      probe.mockRestore();
    });
    const app = await buildApp(
      loadConfig({
        DATA_DIR: f.dir,
        EXECUTION_MODE: "docker",
        HITCHLET_SECRET_KEY_FILE: keyFile,
      }),
      {
        storage: f.db,
        secrets,
      },
    );
    cleanup.push(() => app.close());
    const headers = {
      authorization: `Bearer ${token}`,
      "idempotency-key": randomUUID(),
    };
    const { versionId, requestedBy, deadlineSeconds, ...body } = f.request;
    const scheduled = await app.inject({
      method: "POST",
      url: `/v1/image-versions/${versionId}/validate`,
      headers,
      payload: body,
    });
    expect(scheduled.statusCode).toBe(202);
    const run = scheduled.json();
    expect(run.deadlineMs).toBeGreaterThan(f.now() + 1_790_000);
    f.advance(1_000);
    await f.worker().run(run.operationId);
    const premature = await app.inject({
      method: "POST",
      url: `/v1/image-versions/${versionId}/publish`,
      headers: { ...headers, "idempotency-key": randomUUID() },
      payload: { expectedEntityVersion: await f.version() },
    });
    expect(premature.statusCode).toBe(409);
    await f.worker().run(await f.cleanupId());
    const query = await app.inject({
      method: "GET",
      url: `/v1/image-validations/${run.validationId}`,
      headers,
    });
    expect(query.statusCode).toBe(200);
    const report = query.json();
    expect(report).toMatchObject({
      state: "succeeded",
      cleanupStatus: "complete",
      reportId: run.validationId,
    });
    expect(report.checks).not.toHaveProperty("firstExecutionFailure");
    const stale = await app.inject({
      method: "POST",
      url: `/v1/image-versions/${versionId}/publish`,
      headers: { ...headers, "idempotency-key": randomUUID() },
      payload: { expectedEntityVersion: 1 },
    });
    expect(stale.statusCode).toBe(412);
    expect(stale.json().error.code).toBe("version_conflict");
    const published = await app.inject({
      method: "POST",
      url: `/v1/image-versions/${versionId}/publish`,
      headers: { ...headers, "idempotency-key": randomUUID() },
      payload: { expectedEntityVersion: await f.version() },
    });
    expect(published.statusCode).toBe(200);
    expect(probe).toHaveBeenCalledOnce();
    const alias = await app.inject({
      method: "PUT",
      url: `/v1/images/${f.draft.imageId}/aliases/stable`,
      headers,
      payload: { versionId, expectedVersion: 0 },
    });
    expect(alias.statusCode).toBe(200);
    expect(alias.json()).toMatchObject({ versionId, version: 1 });
    const openapi = (await app.inject("/v1/openapi.json")).json();
    expect(
      openapi.paths["/v1/image-versions/{versionId}/publish"].post.requestBody,
    ).toBeDefined();
    expect(
      openapi.paths["/v1/images/{imageId}/aliases/{alias}"].put.responses[
        "200"
      ],
    ).toBeDefined();
  });
  it("times out a partially created validation at its original deadline and retains a failed audit report", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation({
      ...f.request,
      deadlineSeconds: 1,
    });
    await f
      .worker(
        new PersistentSimulator(
          join(f.dir, "external"),
          "create_after_first_object",
        ),
      )
      .run(run.operationId!);
    f.advance(1_000);
    await f.worker().reconcileBeforeScheduling();
    const report = await f.admin.getValidation(run.validationId);
    expect(report).toMatchObject({
      state: "failed",
      testOutcome: "failed",
      cleanupStatus: "complete",
      reportId: run.validationId,
    });
    expect(report!.checks).toMatchObject({
      terminationReason: "deadline_exceeded",
      failureEvidence: { reason: "deadline_exceeded" },
      cleanupEvidence: { inventory: { completeness: "complete" } },
    });
    expect(await f.claim()).toEqual({ state: "released" });
  });

  it("keeps the claim after a destroy acknowledgement is lost even when Docker inventory is absent, then retries journaled removal", async () => {
    const f = await fixture();
    const run = await f.admin.scheduleValidation(f.request);
    await f.worker().run(run.operationId!);
    let loseResponse = true,
      removals = 0;
    const execution: ExecutionPort = {
      inspect: (p) => f.simulator.inspect(p),
      create: (p, j) => f.simulator.create(p, j),
      ready: (p, i) => f.simulator.ready(p, i),
      revokeStop: (p) => f.simulator.revokeStop(p),
      destroy: async (p, r) => {
        await f.simulator.destroy(p, r);
        if (r.kind === "network_policy") {
          removals++;
          if (loseResponse) {
            loseResponse = false;
            throw new Error("simulated lost network removal ACK");
          }
        }
      },
    };
    await f.worker(execution).run(await f.cleanupId());
    expect(await f.claim()).toEqual({ state: "committed" });
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      state: "releasing",
      testOutcome: "pending",
      reportId: null,
    });
    f.advance(5_000);
    await f.worker(execution).reconcileBeforeScheduling();
    expect(removals).toBe(2);
    expect(await f.admin.getValidation(run.validationId)).toMatchObject({
      state: "succeeded",
      testOutcome: "passed",
      cleanupStatus: "complete",
    });
    expect(await f.claim()).toEqual({ state: "released" });
  });
});

it.each([
  ["smb", ["."], true],
  ["smb", ["workspace"], false],
  ["local", ["."], false],
] as const)(
  "SMB root validation enforces the same explicit grant (%s %j)",
  async (protocol, paths, allowed) => {
    const f = await fixture();
    const storage = await f.admin.createProfile("storage", {
      name: "Exact mounted subtree",
      protocol,
      config: {
        sourceRef: "/exact-smb-library",
        allowedSubpaths: [...paths],
        allowedModes: ["read_write"],
      },
      authorizedConsumerIds: [f.request.requestedBy],
    });
    await f.db.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.verifiedStorageProfileRevisionIds',json_array(?)) WHERE id=?",
      [storage.revisionId, f.node.id],
    );
    const attempt = f.admin.scheduleValidation({
      ...f.request,
      storage: [
        {
          storageProfileId: storage.id,
          authorizedSubpath: ".",
          mountPath: "/workspace/library",
          mode: "read_write",
        },
      ],
    });
    if (allowed)
      expect(await attempt).toMatchObject({ operationId: expect.any(String) });
    else
      await expect(attempt).rejects.toThrow(
        "Storage path or mode exceeds authorization",
      );
  },
);
