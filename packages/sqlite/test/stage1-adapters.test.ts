import { expect, it } from "vitest";
import type { Storage } from "../src/index.js";
import type { SqlValue } from "../src/protocol.js";
import { InventoryHyperVQualification } from "@hitchlet/inventory";
import { SQLiteHyperVAdminStore } from "../src/inventory/hyperv-admin-store.js";
import { SQLiteEngineEnvironmentStore } from "../src/inventory/engine-environment-store.js";
import { SQLiteVmEngineSetupStore } from "../src/inventory/vm-engine-setup-store.js";
import { SQLiteHostRetirementStore } from "../src/inventory/host-retirement-store.js";
import { SQLiteRuntimeBindings } from "../src/execution/runtime-bindings.js";
import { SQLiteProviderConnectionStore } from "../src/execution/provider-connection-store.js";
import { SQLiteImageValidationStore } from "../src/images/image-validation-store.js";
import { SQLiteAdminReadStore } from "../src/images/admin-read-store.js";

type Query = (sql: string, params: readonly SqlValue[]) => unknown;
type Mutation = (
  sql: string,
  params: readonly SqlValue[],
) => { changes: bigint; lastInsertRowid: bigint };

interface FakeHandlers {
  readonly get?: Query;
  readonly all?: Query;
  readonly run?: Mutation;
}

/** Provides the query surface used by adapter mapping tests. */
function fakeStorage(handlers: FakeHandlers): Storage {
  const get = handlers.get ?? (() => undefined);
  const all = handlers.all ?? (() => []);
  const run = handlers.run ?? (() => ({ changes: 1n, lastInsertRowid: 0n }));
  return {
    async run(sql: string, params: readonly SqlValue[] = []) {
      return run(sql, params);
    },
    async get<T = Record<string, SqlValue>>(
      sql: string,
      params: readonly SqlValue[] = [],
    ) {
      return get(sql, params) as T | undefined;
    },
    async all<T = Record<string, SqlValue>>(
      sql: string,
      params: readonly SqlValue[] = [],
    ) {
      return all(sql, params) as T[];
    },
    async batchTransaction() {
      return [];
    },
    async commitFoundationTicket() {
      throw new Error("Foundation is unused in this adapter test");
    },
    async backup() {},
    async check() {},
    async close() {},
  };
}

const identity = {
  installationId: "installation",
  runtimeIdentityId: "runtime",
  connectionRevisionId: "revision",
  allocationId: "allocation",
  generation: 1,
  operationId: "provision",
  controlVersion: 1,
  purpose: "tenant",
};

it("maps Hyper-V attestation targets to parsed business configuration", async () => {
  const queries: string[] = [];
  const config = {
    executionMode: "hyperv",
    runtimeProfile: { runtimeAgent: { id: "agent" } },
  };
  const store = new SQLiteHyperVAdminStore(
    fakeStorage({
      get: (sql: string) => {
        queries.push(sql);
        return {
          runtime_identity_id: "runtime",
          config_json: JSON.stringify(config),
          version: 4n,
          current_revision_id: "revision",
          native_id: "native",
          installation_id: "installation",
        };
      },
    }),
    () => 1000,
    new InventoryHyperVQualification(() => false),
  );
  const target = await store.attestationTarget("node");
  expect(target).toEqual({
    installationId: "installation",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "revision",
    nodeVersion: 4,
    config,
  });
  expect(Object.keys(target!).sort()).toEqual([
    "config",
    "connectionRevisionId",
    "installationId",
    "nodeVersion",
    "runtimeIdentityId",
  ]);
  expect(typeof target!.config).toBe("object");
  expect(queries[0]).toContain("ri.backend_kind='hyperv'");
});

it("maps engine environment target admissions to narrowed business states", async () => {
  let row: Record<string, unknown> | undefined = {
    machineAdmission: "enabled",
    nodeAdmission: "draining",
  };
  const store = new SQLiteEngineEnvironmentStore(
    fakeStorage({ get: () => row }),
  );
  expect(await store.target("actor", "machine", "node", "docker")).toEqual({
    machineAdmission: "enabled",
    nodeAdmission: "draining",
  });
  row = { machineAdmission: "disabled", nodeAdmission: null };
  expect(await store.target("actor", "machine", null, "tart")).toEqual({
    machineAdmission: "disabled",
    nodeAdmission: null,
  });
  row = { machineAdmission: "unexpected", nodeAdmission: null };
  await expect(
    store.target("actor", "machine", null, "hyperv"),
  ).rejects.toThrow(/admission/);
});

it("maps VM engine setup bindings to boolean business facts", async () => {
  const queries: string[] = [];
  const storage = fakeStorage({
    get: (sql: string) => {
      queries.push(sql);
      return {
        runtimeIdentityId: "runtime",
        nodeId: "node",
        machineId: "machine",
        connectionId: "connection",
        enabled: 1n,
        retired: 0n,
        endpoint: "device://enrollment",
      };
    },
  });
  const binding = await new SQLiteVmEngineSetupStore(storage).readBinding(
    "tart",
    {
      installationId: "installation",
      runtimeIdentityId: "runtime",
      nativeRuntimeNamespaceId: "namespace",
    },
  );
  expect(binding).toEqual({
    runtimeIdentityId: "runtime",
    nodeId: "node",
    machineId: "machine",
    connectionId: "connection",
    enabled: true,
    retired: false,
    endpoint: "device://enrollment",
  });
  expect(Object.keys(binding!).sort()).toEqual([
    "connectionId",
    "enabled",
    "endpoint",
    "machineId",
    "nodeId",
    "retired",
    "runtimeIdentityId",
  ]);
  expect(queries[0]).toContain(
    "EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||n.id AND o.state='succeeded') AS retired",
  );
});

it("maps host retirement projections and pending counts to business numbers", async () => {
  const storage = fakeStorage({
    all: () => [
      {
        id: "machine",
        name: "Host",
        mode: "normal",
        retired_at_ms: null,
        device_service: 1n,
        remote_ssh: 0n,
        pending: 2n,
        tickets: JSON.stringify(["ticket-1"]),
      },
    ],
  });
  expect(await new SQLiteHostRetirementStore(storage).list()).toEqual([
    {
      machineId: "machine",
      deviceService: true,
      name: "Host",
      mode: "normal",
      state: "draining",
      pendingAllocations: 2,
      affectedTickets: ["ticket-1"],
    },
  ]);
});

it("maps retired guest dependencies with boolean persistence flags", async () => {
  const storage = fakeStorage({
    get: () => ({ accessSecretRef: "secret:reference" }),
    all: (sql: string) =>
      sql.includes("ticket_storage_grants")
        ? [
            {
              id: "grant",
              revisionId: "storage-revision",
              target: "/workspace",
              mode: "read_write",
              authorizedSubpath: "data",
            },
          ]
        : [
            {
              kind: "volume",
              id: "volume",
              source: "source",
              target: "/data",
              mode: "read_write",
              persistent: 1n,
            },
            {
              kind: "secret",
              id: null,
              source: null,
              target: null,
              mode: null,
              persistent: 0n,
            },
            {
              kind: "directory",
              id: "dir",
              source: null,
              target: null,
              mode: null,
              persistent: null,
            },
          ],
  });
  const dependencies = await new SQLiteRuntimeBindings(
    storage,
  ).retiredGuestDependencies(identity);
  expect(dependencies).toEqual({
    accessSecretRef: "secret:reference",
    storageGrants: [
      {
        id: "grant",
        revisionId: "storage-revision",
        target: "/workspace",
        mode: "read_write",
        authorizedSubpath: "data",
      },
    ],
    references: [
      {
        kind: "volume",
        id: "volume",
        source: "source",
        target: "/data",
        mode: "read_write",
        persistent: true,
      },
      {
        kind: "secret",
        id: null,
        source: null,
        target: null,
        mode: null,
        persistent: false,
      },
      {
        kind: "directory",
        id: "dir",
        source: null,
        target: null,
        mode: null,
        persistent: false,
      },
    ],
  });
  expect(
    dependencies!.references.every(
      (reference) => typeof reference.persistent === "boolean",
    ),
  ).toBe(true);
});

it("maps VM runtime bindings to executionMode and parsed runtimeProfile", async () => {
  let config: Record<string, unknown> = {
    executionMode: "tart",
    runtimeProfile: { runtimeAgent: { id: "agent" } },
  };
  let query = "";
  const storage = fakeStorage({
    get: (sql: string) => {
      query = sql;
      return {
        installation_id: "installation",
        runtime_identity_id: "runtime",
        native_runtime_namespace_id: "namespace",
        connection_revision_id: "revision",
        config_json: JSON.stringify(config),
      };
    },
  });
  const bindings = new SQLiteRuntimeBindings(storage);
  const provision = await bindings.vmProvision(identity);
  expect(provision).toEqual({
    installationId: "installation",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "revision",
    nativeRuntimeNamespaceId: "namespace",
    executionMode: "tart",
    runtimeProfile: { runtimeAgent: { id: "agent" } },
  });
  expect(Object.keys(provision!).sort()).toEqual([
    "connectionRevisionId",
    "executionMode",
    "installationId",
    "nativeRuntimeNamespaceId",
    "runtimeIdentityId",
    "runtimeProfile",
  ]);
  expect(query).toContain("n.backend_kind IN ('tart','hyperv')");
  expect(query).toContain(
    "ri.native_kind=CASE n.backend_kind WHEN 'hyperv' THEN 'hyperv_host' ELSE 'tart_host' END",
  );
  expect(query).toContain("pc.backend_kind=n.backend_kind");
  config = { runtimeProfile: { runtimeAgent: { id: "agent" } } };
  expect((await bindings.vmProvision(identity))?.executionMode).toBe("");
  config = {
    executionMode: 7,
    runtimeProfile: { runtimeAgent: { id: "agent" } },
  };
  expect((await bindings.vmProvision(identity))?.executionMode).toBe("");

  let cleanupSql = "";
  let cleanupParams: readonly SqlValue[] = [];
  const cleanupStorage = fakeStorage({
    get: (sql: string, params: readonly SqlValue[]) => {
      cleanupSql = sql;
      cleanupParams = params;
      return {
        installation_id: "installation",
        runtime_identity_id: "runtime",
        native_runtime_namespace_id: "namespace",
        connection_revision_id: "revision",
        config_json: JSON.stringify({
          executionMode: "hyperv",
          runtimeProfile: { runtimeAgent: { id: "agent" } },
        }),
      };
    },
  });
  const cleanup = await new SQLiteRuntimeBindings(cleanupStorage).vmCleanup(
    identity,
    {
      cleanupOperationId: "cleanup",
      createOperationId: "create",
      ownerToken: "owner",
      operationVersion: 2,
    },
    5,
    1000,
  );
  expect(cleanup?.executionMode).toBe("hyperv");
  expect(cleanup?.runtimeProfile).toEqual({ runtimeAgent: { id: "agent" } });
  expect(cleanupSql).toContain(
    "json_extract(cleanup.intent_json,'$.executionMode')=n.backend_kind",
  );
  expect(cleanupSql).toContain(
    "json_extract(created.intent_json,'$.executionMode')=n.backend_kind",
  );
  expect(cleanupParams.slice(0, 5)).toEqual([
    "create",
    "cleanup",
    "owner",
    2,
    1000,
  ]);
});

it("maps Docker allocation bindings and parsed protection rules", async () => {
  const queries: string[] = [];
  const storage = fakeStorage({
    get: (sql: string) => {
      queries.push(sql);
      return {
        actual_revision_id: "revision",
        endpoint_ref: "ssh://host:22",
        provider_endpoint_id: "environment",
        native_id: "engine",
        config_json: JSON.stringify({
          transport: "ssh",
          runtimeProfile: { runtimeAgent: { id: "agent" } },
        }),
        evidence_json: JSON.stringify({
          dockerVersion: "29.0.0",
          transport: "ssh",
        }),
        recovered_guest: 1n,
        effective_deny_id: "deny",
        effective_deny_rules: JSON.stringify([
          { cidr: "10.0.0.0/8", protocol: "any", ports: "any" },
        ]),
      };
    },
  });
  const binding = await new SQLiteRuntimeBindings(storage).dockerAllocation(
    identity,
    undefined,
  );
  expect(binding).toEqual({
    revisionId: "revision",
    endpointRef: "ssh://host:22",
    providerEndpointId: "environment",
    nativeEngineId: "engine",
    recoveredGuest: true,
    runtimeProfile: { runtimeAgent: { id: "agent" } },
    providerEvidence: { dockerVersion: "29.0.0" },
    protection: {
      revisionId: "deny",
      rules: [{ cidr: "10.0.0.0/8", protocol: "any", ports: "any" }],
    },
  });
  expect(queries[0]).toContain("WITH recovered AS (");
  expect(queries[0]).toContain(
    "json_extract(r.config_json,'$.transport') IN ('ssh','device')",
  );
  expect(queries[0]).toContain(
    "LEFT JOIN host_retirements retirement ON retirement.machine_id=a.machine_id AND retirement.retired_at_ms IS NOT NULL",
  );
});

it("maps VM device bindings to booleans and numeric witnesses", async () => {
  const connectionStore = new SQLiteProviderConnectionStore(
    fakeStorage({
      get: () => ({
        backend: "tart",
        enrollmentId: "enrollment",
        installationId: "installation",
        runtimeIdentityId: "runtime",
        namespaceId: "namespace",
        revisionId: "revision",
        activeEndpoint: "device://enrollment",
        retired: 1n,
      }),
    }),
  );
  expect(
    await connectionStore.vmDeviceCandidate("connection", "machine"),
  ).toEqual({
    backend: "tart",
    enrollmentId: "enrollment",
    installationId: "installation",
    runtimeIdentityId: "runtime",
    namespaceId: "namespace",
    revisionId: "revision",
    activeEndpoint: "device://enrollment",
    retired: true,
  });

  const listStore = new SQLiteProviderConnectionStore(
    fakeStorage({
      all: () => [
        {
          connectionId: "connection",
          name: "VM",
          backendKind: "tart",
          activeEndpoint: "device://enrollment",
          enrollmentId: "enrollment",
          retired: 1n,
          adoptable: 0n,
        },
      ],
    }),
  );
  expect(await listStore.listVmDeviceConnections("machine")).toEqual([
    {
      connectionId: "connection",
      name: "VM",
      backendKind: "tart",
      activeEndpoint: "device://enrollment",
      enrollmentId: "enrollment",
      retired: true,
      adoptable: false,
    },
  ]);

  const witnessStore = new SQLiteProviderConnectionStore(
    fakeStorage({
      all: () => [
        {
          allocationId: "allocation",
          operationId: "operation",
          connectionRevisionId: "revision",
          nativeId: "native",
          purpose: "tenant",
          generation: 2n,
          controlVersion: 3n,
          controllerEpoch: 4n,
        },
      ],
    }),
  );
  const witnesses = await witnessStore.vmBindingWitnesses("connection", false);
  expect(witnesses).toEqual([
    {
      allocationId: "allocation",
      operationId: "operation",
      connectionRevisionId: "revision",
      nativeId: "native",
      purpose: "tenant",
      generation: 2,
      controlVersion: 3,
      controllerEpoch: 4,
    },
  ]);
  expect(
    witnesses.every((witness) => typeof witness.generation === "number"),
  ).toBe(true);

  const revisionStore = new SQLiteProviderConnectionStore(
    fakeStorage({
      get: () => ({
        enrollmentId: "enrollment",
        namespaceId: "namespace",
        cleanupOnly: 1n,
        revisionId: "revision",
      }),
    }),
  );
  const revision = await revisionStore.vmDeviceRevision("revision", "tart");
  expect(revision).toEqual({
    enrollmentId: "enrollment",
    namespaceId: "namespace",
    cleanupOnly: true,
    revisionId: "revision",
  });
  expect(Object.keys(revision!).sort()).toEqual([
    "cleanupOnly",
    "enrollmentId",
    "namespaceId",
    "revisionId",
  ]);
});

it("maps provider discovery operations and boolean replay state", async () => {
  const intent = {
    type: "tart.discovery",
    runtimeIdentityId: "runtime",
    runtimeProfile: { runtimeAgent: { id: "agent" } },
    connectionId: "connection",
    revisionId: "revision",
  };
  const result = { duplicateRuntime: false, connectionId: "connection" };
  const storage = fakeStorage({
    get: (sql: string) => {
      if (sql.includes("FROM installations WHERE singleton=1")) {
        return { installation_id: "installation", controller_epoch: 1n };
      }
      return {
        id: "operation",
        state: "succeeded",
        intent_json: JSON.stringify(intent),
        result_json: JSON.stringify(result),
        created_at_ms: 10n,
        updated_at_ms: 20n,
      };
    },
  });
  const store = new SQLiteProviderConnectionStore(storage, () => 100);
  expect(await store.findDiscovery("operation")).toEqual({
    operationId: "operation",
    state: "succeeded",
    intent,
    result,
    createdAtMs: 10,
    updatedAtMs: 20,
  });
  expect(
    await store.beginDiscovery(
      "operation",
      {
        runtimeIdentityId: "runtime",
        runtimeProfile: { runtimeAgent: { id: "agent" } },
      },
      "tart",
    ),
  ).toEqual({
    complete: true,
    installationId: "installation",
    connectionId: "connection",
    revisionId: "revision",
  });
});

it("maps draft version and alias read projections to contract shapes", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const imageId = "10000000-0000-4000-8000-000000000001";
  const versionId = "10000000-0000-4000-8000-000000000002";
  const artifactId = "10000000-0000-4000-8000-000000000003";
  const storage = fakeStorage({
    get: (sql: string) => {
      if (sql.includes("FROM image_versions v JOIN images i")) {
        return {
          id: versionId,
          image_id: imageId,
          name: "Draft",
          description: "Draft description",
          version: "v1",
          status: "validating",
          entity_version: 2n,
          manifest_json: JSON.stringify({ manifestVersion: 1 }),
          created_at_ms: 1n,
          updated_at_ms: 2n,
        };
      }
      if (sql.includes("FROM images WHERE id=?")) {
        return { id: imageId };
      }
      return undefined;
    },
    all: (sql: string) => {
      if (sql.includes("FROM image_artifacts WHERE image_version_id=?")) {
        return [
          {
            id: artifactId,
            backend_kind: "hyperv",
            environment_kind: "vm",
            architecture: "amd64",
            guest_os: "linux",
            artifact_ref: "template",
            content_digest: digest,
            minimum_cpu_millis: 1000n,
            minimum_memory_mib: 1024n,
            minimum_scratch_mib: 0n,
            requirements_json: JSON.stringify({
              bootstrap: {
                mechanism: "hyperv-guest-bootstrap-v1",
                contractVersion: "1",
                identityReset: true,
              },
              requiredCapabilities: [],
            }),
            access_recipe_json: JSON.stringify({
              accessProtocols: ["ssh"],
              ports: [22],
              account: "workspace",
              allowedSourceCidrs: [],
              discovery: "guest_ipv4",
              readiness: "authenticated_ssh",
            }),
          },
        ];
      }
      if (sql.includes("FROM image_aliases WHERE image_id=?")) {
        return [
          {
            image_id: imageId,
            alias: "latest",
            image_version_id: versionId,
            version: 3n,
          },
        ];
      }
      return [];
    },
  });
  const draft = await new SQLiteImageValidationStore(storage).getDraftVersion(
    versionId,
  );
  expect(draft?.version).toMatchObject({
    id: versionId,
    imageId,
    status: "validating",
    entityVersion: 2,
  });
  expect(draft?.artifacts[0]).toMatchObject({
    id: artifactId,
    provider: "hyperv",
    kind: "vm",
    guestOs: "linux",
    digest,
  });
  expect(
    await new SQLiteAdminReadStore(storage).listImageAliases(imageId),
  ).toEqual([
    {
      imageId,
      alias: "latest",
      versionId,
      version: 3,
    },
  ]);
});
