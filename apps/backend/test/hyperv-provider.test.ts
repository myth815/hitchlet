import { createHash, generateKeyPairSync } from "node:crypto";
import { guestChannel, relayProfile } from "./fixtures/hyperv-linux-project.js";
import ssh2 from "ssh2";
import { expect, it, vi } from "vitest";
import { HYPERV_UBUNTU_PLATFORM_BOOTSTRAP } from "@hitchlet/contracts/admin";
import {
  hyperVGuestBootstrapReceiptSchema,
  hyperVRuntimeFactsRequestSchema,
  hyperVRuntimeActionRequestSchema,
  type HyperVInspection,
  type HyperVRequest,
  type HyperVGuestBootstrapRequest,
} from "@hitchlet/contracts/internal";
import { ExecutionProviderDispatcher } from "@hitchlet/execution-engine";
import {
  HyperVExecutionProvider,
  type HyperVExecutionProviderOptions,
} from "@hitchlet/provider-hyperv/provider";
import { encodeEd25519OpenSshKey } from "@hitchlet/sqlite/access";
import { createHyperVExecutionResolver } from "../src/bootstrap/providers/hyperv/hyperv-runtime-resolver.js";
import type {
  ProvisionPlan,
  OwnedResource,
  ResourceJournal,
  InventoryEvidence,
} from "@hitchlet/execution-contract";
function key() {
  const privateKey = encodeEd25519OpenSshKey(
    generateKeyPairSync("ed25519").privateKey,
  );
  const parsed = ssh2.utils.parseKey(privateKey);
  if (parsed instanceof Error) throw parsed;
  return {
    privateKey,
    publicKey: "ssh-ed25519 " + parsed.getPublicSSH().toString("base64"),
    fingerprint:
      "SHA256:" +
      createHash("sha256")
        .update(parsed.getPublicSSH())
        .digest("base64")
        .replace(/=+$/, ""),
  };
}
function fixture(
  os: "windows" | "linux" = "windows",
  purpose: ProvisionPlan["identity"]["purpose"] = "validation",
  managedConsole = false,
) {
  const client = key(),
    host = key();
  const identity = {
    installationId: "i",
    runtimeIdentityId: "r",
    connectionRevisionId: "c",
    allocationId: "a",
    generation: 1,
    operationId: "create",
    controlVersion: 1,
    purpose,
  };
  const plan: ProvisionPlan = {
    deadlineMs: Date.now() + 60_000,
    runtimeConfig: { executionMode: "hyperv" },
    identity,
    artifact: {
      id: "artifact",
      ref: "template",
      digest: "sha256:" + "a".repeat(64),
      guestOS: os,
      architecture: "amd64",
    },
    resources: {
      request: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
      limit: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
      isolation: "virtual_machine",
      scratchEnforcement: "best_effort",
      accelerators: [],
    },
    resolved: {
      id: "resolved",
      contractHash: "contract",
      selectionHash: "selection",
      mounts: [],
      network: {
        grantId: "n",
        revisionId: "n1",
        frozenPlatformDenyRevisionId: "d1",
        platformDenyRevisionId: "d1",
        mode: "trusted_nat",
        ipv6: "not_enforced",
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        managementDenyRules: [],
        enforcement: "hyperv_nat",
        verificationRequired: false,
      },
    },
    accessProtocol: "ssh",
    bootstrap: {
      mechanism: "hyperv-guest-bootstrap-v1",
      contractVersion: "1",
      identityReset: true,
    },
    access: {
      accessProtocols: ["ssh"],
      ports: [22],
      account: "workspace",
      allowedSourceCidrs: [],
      discovery: "guest_ipv4",
      readiness: "authenticated_ssh",
    },
  };
  const base = {
    id: "00000000-0000-4000-8000-000000000001",
    owner: "owned",
    directory: "E:\\Hitchlet\\allocation",
    configurationPath: "E:\\Hitchlet\\allocation\\config",
    diskPaths: ["E:\\Hitchlet\\allocation\\os.vhdx"],
    cpus: 2,
    memoryMiB: 2048,
    dynamicMemory: false,
    generation: 2 as const,
    state: "running" as const,
    switchNames: ["Default Switch"],
    dynamicMac: true,
    ...(os === "linux"
      ? {
          biosUuid: "00000000-0000-4000-8000-000000000011",
          ethernetMac: "00155d412345",
          linuxHostPublicKey: host.publicKey,
        }
      : {}),
    ipv4: ["192.0.2.10"],
  };
  let observation: HyperVInspection = {
    identity,
    presence: "absent",
    inventoryComplete: true,
    bootstrapStatus: "not_implemented",
  };
  let unknownCleanup = false;
  const runtime = {
    inspect: vi.fn(async () => structuredClone(observation)),
    reconcile: vi.fn(async (_request: HyperVRequest) => {
      observation = {
        identity,
        presence: "present",
        inventoryComplete: true,
        bootstrapStatus: "not_implemented",
        requestedEnvironment: { guestOs: os, architecture: "amd64" },
        vm: base,
      };
      return structuredClone(observation);
    }),
    bootstrapApply: vi.fn(async (request: HyperVGuestBootstrapRequest) => {
      const { clientPublicKey: _, ...fields } = request;
      const receipt = hyperVGuestBootstrapReceiptSchema.parse({
        ...fields,
        status: "applied",
        ...(managedConsole ? { managedConsole: true } : {}),
        hostPublicKey: host.publicKey,
        hostKeyFingerprint: host.fingerprint,
        observedAt: new Date().toISOString(),
      });
      observation = {
        ...observation,
        bootstrapStatus: "applied",
        bootstrapReceipt: receipt,
      };
      return structuredClone(observation);
    }),
    stop: vi.fn(async () => {
      if (observation.vm)
        observation = {
          ...observation,
          vm: { ...observation.vm, state: "stopped" },
        };
      return structuredClone(observation);
    }),
    destroy: vi.fn(async () => {
      observation = unknownCleanup
        ? {
            identity,
            presence: "unknown",
            inventoryComplete: false,
            bootstrapStatus: "not_implemented",
          }
        : {
            identity,
            presence: "absent",
            inventoryComplete: true,
            bootstrapStatus: "not_implemented",
          };
      return structuredClone(observation);
    }),
  };
  const binding = {
    runtimeIdentityId: "r",
    connectionRevisionId: "c",
    artifactDigest: plan.artifact.digest,
  };
  const options: HyperVExecutionProviderOptions = {
    resolveRuntime: vi.fn(async () => ({
      ...binding,
      template: {
        configPath: "E:\\Templates\\base.vmcx",
        configSha256: "b".repeat(64),
        guestOs: os,
        architecture: "amd64" as const,
        generation: 2 as const,
      },
      switchName: "Default Switch",
      runtime,
      ...(os === "linux"
        ? {
            infrastructureGuest: {
              username: "platform",
              hostPublicKey: host.publicKey,
              privateKey: client.privateKey,
            },
          }
        : {}),
    })),
    resolveProvisionInventory: vi.fn(async () => ({ ...binding, runtime })),
    resolveCleanupRuntime: vi.fn(async () => ({ ...binding, runtime })),
    accessMaterials: {
      getOrCreate: vi.fn(async () => ({ ...client, secretRef: "fixture" })),
      readExisting: vi.fn(async () => ({ ...client, secretRef: "fixture" })),
    },
    ssh: {
      verify: vi.fn(async () => ({
        authenticated: true as const,
        username: "workspace",
        hostKeyFingerprint: host.fingerprint,
        clientPublicKeyFingerprint: client.fingerprint,
        guestOs: os,
        architecture: "amd64" as const,
        scratchWritable: true as const,
      })),
    },
  };
  const execution = new HyperVExecutionProvider(options);
  const dispatcher = new ExecutionProviderDispatcher({ hyperv: execution }, [
    "hyperv",
  ]);
  const recorded: OwnedResource[] = [];
  const journal: ResourceJournal = {
    beforeCreate: vi.fn(async () => undefined),
    assertActive: vi.fn(async () => undefined),
    recordCreated: vi.fn(async (resource) => {
      recorded.push(resource);
    }),
    reportCreateInventory: vi.fn(),
  };
  const cleanup: ProvisionPlan = {
    ...plan,
    executionPhase: "cleanup",
    cleanupAuthorization: {
      createOperationId: "create",
      cleanupOperationId: "cleanup",
      ownerToken: "fixture-owner",
      operationVersion: 7,
    },
  };
  const inventory = (objects: readonly OwnedResource[]): InventoryEvidence => ({
    identity,
    completeness: "complete",
    runtime: { runtimeIdentityId: "r", connectionRevisionId: "c" },
    objects,
  });
  return {
    host,
    client,
    plan,
    cleanup,
    execution,
    dispatcher,
    options,
    runtime,
    journal,
    recorded,
    inventory,
    setUnknownCleanup() {
      unknownCleanup = true;
    },
    setObservation(o: HyperVInspection) {
      observation = o;
    },
    get observation() {
      return observation;
    },
  };
}
it.each(["windows", "linux"] as const)(
  "uses shared ExecutionPort for %s/amd64 creation, guest evidence, SSH and precise cleanup",
  async (os) => {
    const f = fixture(os);
    const objects = await f.dispatcher.create(f.plan, f.journal);
    expect(f.journal.beforeCreate).toHaveBeenCalledOnce();
    expect(f.recorded).toEqual(objects);
    expect(objects[0]!.details?.nativeName).toBe(
      vi.mocked(f.journal.beforeCreate!).mock.calls[0]![0].name,
    );
    expect(objects[0]!.details?.nativeVmId).toBe(objects[0]!.id);
    expect(objects[0]!.evidence.resourcesHash).toBe(
      createHash("sha256")
        .update(JSON.stringify(f.plan.resources))
        .digest("hex"),
    );
    const ready = await f.dispatcher.ready(f.plan, f.inventory(objects));
    expect(ready.managedConsole).toBeUndefined();
    expect(ready).toMatchObject({
      bootstrapComplete: true,
      offlineLeaseEnforcement: "unsupported",
      objectIds: [objects[0]!.id],
      access: { host: "192.0.2.10", username: "workspace" },
    });
    expect(f.runtime.bootstrapApply.mock.calls[0]![0].guestOs).toBe(os);
    const request = f.runtime.reconcile.mock.calls[0]![0] as HyperVRequest;
    if (os === "linux") {
      const { identity, vmId, guestOs, architecture, ...seed } =
        f.runtime.bootstrapApply.mock.calls[0]![0];
      expect(request.linuxBootstrap).toEqual(seed);
    } else expect(request.linuxBootstrap).toBeUndefined();
    expect((f.options.ssh.verify as any).mock.calls[0]![0].guestOs).toBe(os);
    await f.dispatcher.revokeStop(f.cleanup);
    expect((await f.dispatcher.inspect(f.cleanup)).presence).toBe("present");
    const cleanup = await f.dispatcher.destroy(f.cleanup, objects[0]!);
    expect(cleanup).toMatchObject({
      presence: "absent",
      networkRules: "not_applicable",
      resourceId: objects[0]!.id,
    });
    expect((await f.dispatcher.inspect(f.cleanup)).presence).toBe("absent");
  },
);
it("projects a managed console only from an initialized Windows workspace", async () => {
  const f = fixture("windows", "tenant", true);
  const objects = await f.dispatcher.create(f.plan, f.journal);
  expect(f.journal.reportCreateInventory).toHaveBeenCalledExactlyOnceWith(
    f.inventory(objects),
  );
  const ready = await f.dispatcher.ready(f.plan, f.inventory(objects));
  expect(ready.managedConsole).toBe(true);
});
it("journals the first Windows create using its already-confirmed absence", async () => {
  const f = fixture("windows", "tenant");
  const observation = await f.execution.inspect(f.plan);
  expect(f.options.resolveProvisionInventory).toHaveBeenCalledExactlyOnceWith(
    f.plan,
  );
  expect(f.options.resolveRuntime).not.toHaveBeenCalled();
  expect(observation.presence).toBe("absent");
  if (observation.presence !== "absent") throw Error("Expected absence");
  const journal = { ...f.journal, initialAbsence: observation.evidence };
  const resources = await f.execution.create(f.plan, journal);
  expect(f.runtime.inspect).toHaveBeenCalledOnce();
  expect(f.journal.beforeCreate).toHaveBeenCalledOnce();
  expect(
    vi.mocked(f.journal.beforeCreate!).mock.invocationCallOrder[0],
  ).toBeLessThan(f.runtime.reconcile.mock.invocationCallOrder[0]!);
  expect(f.journal.reportCreateInventory).toHaveBeenCalledWith(
    f.inventory(resources),
  );
  await expect(
    f.execution.create(f.plan, {
      ...journal,
      initialAbsence: {
        ...observation.evidence,
        identity: { ...f.plan.identity, allocationId: "different" },
      },
    }),
  ).rejects.toThrow();
  expect(f.runtime.reconcile).toHaveBeenCalledOnce();
});

it("reuses authenticated template proof only within the same Windows provision attempt and binding", async () => {
  const f = fixture("windows", "tenant");
  const runtime = await f.options.resolveRuntime(f.plan);
  const plan = f.plan;
  const nativeRuntimeNamespaceId = "cbcf255a-e182-419e-bc68-21149746d901";
  const runtimeProfile = {
    switchName: runtime.switchName,
    managementDenyRevisionId: "5c7d4ab5-5d14-4ce3-80cb-68db923de1b3",
    managementDenyRules: [],
  };
  const vmProvision = vi.fn(async () => ({
    ...plan.identity,
    nativeRuntimeNamespaceId,
    executionMode: "hyperv",
    runtimeProfile,
  }));
  let published = true;
  const exchangeJson = vi.fn(async (_path: string, payload: unknown) => {
    if (_path === "/v1/hyperv/actions") {
      const action = hyperVRuntimeActionRequestSchema.parse(payload);
      expect(action.action.kind).toBe("inspect");
      expect(action.expectedNativeRuntimeNamespaceId).toBe(
        nativeRuntimeNamespaceId,
      );
      return {
        requestNonce: action.requestNonce,
        installationId: action.installationId,
        runtimeIdentityId: action.runtimeIdentityId,
        result: {
          identity: plan.identity,
          presence: "absent",
          inventoryComplete: true,
          bootstrapStatus: "not_implemented",
        },
      };
    }
    const { requestNonce, installationId, runtimeIdentityId } =
      hyperVRuntimeFactsRequestSchema.parse(payload);
    return {
      requestNonce,
      installationId,
      runtimeIdentityId,
      facts: {
        available: true,
        hostOS: "windows",
        hostArchitecture: "AMD64",
        nativeRuntimeNamespaceId,
        implementedOperations: [],
        templates: published
          ? [
              {
                name: plan.artifact.ref,
                artifactDigest: plan.artifact.digest,
                proofKind: "sealed_export_bundle_v1",
                sealedAt: new Date(Date.now() - 1_000).toISOString(),
                template: runtime.template,
              },
            ]
          : [],
      },
    };
  });
  const { resolveRuntime: resolver, resolveProvisionInventory } =
    createHyperVExecutionResolver(
      {
        vmProvision,
        vmCleanup: async () => undefined,
        hyperVGuestDockerCredential: async () => undefined,
      },
      {
        get: async () => {
          throw Error("Device transport owns authentication");
        },
      },
      1,
      Date.now,
      { forRevision: async () => ({ exchangeJson }) },
    );
  published = false;
  const inventory = await resolveProvisionInventory(plan);
  expect(exchangeJson).not.toHaveBeenCalled();
  expect(await inventory.runtime.inspect(plan.identity)).toMatchObject({
    presence: "absent",
  });
  expect(exchangeJson).toHaveBeenCalledTimes(1);
  await expect(resolver(plan, "ready")).rejects.toThrow(
    "Hyper-V frozen export proof",
  );
  await expect(resolver(plan, "create")).rejects.toThrow(
    "Hyper-V frozen export proof",
  );
  published = true;
  exchangeJson.mockClear();
  expect(await resolver(plan, "create")).toMatchObject({
    template: runtime.template,
  });
  expect(await resolver(plan, "ready")).toMatchObject({
    template: runtime.template,
  });
  expect(exchangeJson).toHaveBeenCalledOnce();
  expect(await resolver({ ...plan }, "ready")).toMatchObject({
    template: runtime.template,
  });
  expect(exchangeJson).toHaveBeenCalledTimes(2);
  await resolver(plan, "create");
  runtimeProfile.switchName = "Replacement switch";
  expect(await resolver(plan, "ready")).toMatchObject({
    switchName: "Replacement switch",
  });
  expect(exchangeJson).toHaveBeenCalledTimes(4);
  const wrongNamespace = {
    ...(await vmProvision()),
    nativeRuntimeNamespaceId: "bb498d93-3153-4c04-93fe-605ed517ad65",
  };
  vmProvision.mockResolvedValueOnce(wrongNamespace);
  await expect(resolver(plan, "ready")).rejects.toThrow(
    "Hyper-V frozen export proof",
  );
  expect(exchangeJson).toHaveBeenCalledTimes(5);
});

it("hands the exact Windows inventory GUID to bootstrap and reads native facts again after SSH", async () => {
  const f = fixture("windows");
  const [resource] = await f.execution.create(f.plan, f.journal);
  expect(resource?.id).toBeDefined();
  const inventory = f.inventory([resource!]);
  f.runtime.inspect.mockClear();
  await f.execution.ready(f.plan, inventory);
  expect(f.runtime.bootstrapApply).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ vmId: resource!.id }),
  );
  expect(f.runtime.inspect).toHaveBeenCalledOnce();
  expect(
    vi.mocked(f.options.ssh.verify).mock.invocationCallOrder[0],
  ).toBeLessThan(f.runtime.inspect.mock.invocationCallOrder[0]!);

  vi.mocked(f.options.ssh.verify).mockClear();
  // A well-formed native receipt for a different VM still cannot publish access.
  f.runtime.bootstrapApply.mockResolvedValueOnce(f.observation);
  await expect(
    f.execution.ready(
      f.plan,
      f.inventory([
        { ...resource!, id: "11111111-1111-4111-8111-111111111111" },
      ]),
    ),
  ).rejects.toThrow("Hyper-V bootstrap receipt mismatch");
  expect(f.options.ssh.verify).not.toHaveBeenCalled();
  f.runtime.inspect.mockImplementationOnce(async () => ({
    ...f.observation,
    vm: { ...f.observation.vm!, ipv4: ["192.0.2.11"] },
  }));
  await expect(f.execution.ready(f.plan, inventory)).rejects.toThrow(
    "Hyper-V endpoint changed during readiness",
  );
});
it("qualifies and provisions platform Ubuntu only after native VM and Docker identity match", async () => {
  const f = fixture("linux", "infrastructure");
  const platform: ProvisionPlan = {
    ...f.plan,
    accessProtocol: "none",
    bootstrap: {
      ...f.plan.bootstrap,
      mechanism: HYPERV_UBUNTU_PLATFORM_BOOTSTRAP,
    },
  };
  const evidence = {
    guestSystemUuid: "00000000-0000-4000-8000-000000000011",
    ethernetMacs: ["00155d412345"],
    engineId: "native-docker-fixture",
  };
  const verify = vi.fn().mockResolvedValue(evidence);
  const execution = new HyperVExecutionProvider({
    ...f.options,
    verifyInfrastructure: verify,
  });
  const objects = await execution.create(platform, f.journal);
  const receipt = await execution.ready(platform, f.inventory(objects));
  expect(receipt.infrastructure).toEqual({
    vmId: objects[0]!.id,
    guestSystemUuid: evidence.guestSystemUuid,
    engineId: evidence.engineId,
    guestHost: "192.0.2.10",
  });
  expect(verify.mock.calls[0]?.[0]?.host).toBe(
    receipt.infrastructure?.guestHost,
  );
  expect(receipt.access).toBeUndefined();
  expect(f.runtime.bootstrapApply).not.toHaveBeenCalled();
  expect(f.options.accessMaterials.getOrCreate).not.toHaveBeenCalled();
  verify.mockResolvedValue({ ...evidence, ethernetMacs: ["00155d414141"] });
  await expect(execution.ready(platform, f.inventory(objects))).rejects.toThrow(
    "does not match the native VM identity",
  );
  await expect(
    execution.create(
      { ...platform, identity: { ...platform.identity, purpose: "tenant" } },
      f.journal,
    ),
  ).rejects.toThrow();
});
it("returns no ready receipt before initialization, and does not create a second VM on recovery", async () => {
  const f = fixture();
  const objects = await f.execution.create(f.plan, f.journal);
  f.runtime.bootstrapApply.mockImplementation(async () => f.observation);
  await expect(
    f.execution.ready(f.plan, f.inventory(objects)),
  ).rejects.toThrow();
  await f.execution.create(f.plan, f.journal);
  expect(f.journal.beforeCreate).toHaveBeenCalledOnce();
  expect(f.options.ssh.verify).not.toHaveBeenCalled();
});
it("retains unknown cleanup and does not confuse release intent with absence", async () => {
  const f = fixture();
  const objects = await f.execution.create(f.plan, f.journal);
  f.setUnknownCleanup();
  await expect(f.execution.destroy(f.cleanup, objects[0]!)).rejects.toThrow(
    "absence not confirmed",
  );
  expect((await f.execution.inspect(f.cleanup)).presence).toBe("unknown");
});
it("keeps endpoint close failures distinct when cleanup inventory confirms absence", async () => {
  const f = fixture();
  const endpoints = {
    ensure: vi.fn(async () => ({ host: "127.0.0.1", port: 22 })),
    close: vi.fn().mockRejectedValue(Error("private relay detail")),
  };
  const execution = new HyperVExecutionProvider({ ...f.options, endpoints });
  expect(await execution.inspect(f.cleanup)).toEqual({
    presence: "unknown",
    reason: "ssh_endpoint_failed",
  });
});
it("rejects foreign owner and missing cleanup authorization before native delete", async () => {
  const f = fixture();
  const objects = await f.execution.create(f.plan, f.journal);
  await expect(
    f.execution.destroy(f.cleanup, {
      ...objects[0]!,
      identity: { ...f.plan.identity, allocationId: "foreign" },
    }),
  ).rejects.toThrow("owner mismatch");
  await expect(f.execution.revokeStop(f.plan)).rejects.toThrow(
    "durable operation",
  );
  expect(f.runtime.destroy).not.toHaveBeenCalled();
  expect(f.runtime.stop).not.toHaveBeenCalled();
});
it("cleans existing allocations through the cleanup resolver even if publication is unavailable", async () => {
  const f = fixture();
  const objects = await f.execution.create(f.plan, f.journal);
  (f.options.resolveRuntime as any).mockRejectedValue(
    Error("connection disabled/template expired"),
  );
  await f.execution.revokeStop(f.cleanup);
  expect((await f.execution.destroy(f.cleanup, objects[0]!)).presence).toBe(
    "absent",
  );
  expect(f.options.resolveCleanupRuntime).toHaveBeenCalled();
  await expect(f.execution.create(f.plan, f.journal)).rejects.toThrow(
    "disabled",
  );
});
it("rejects inaccurate guest OS or SSH fingerprint before publishing access", async () => {
  const f = fixture();
  const objects = await f.execution.create(f.plan, f.journal);
  (f.options.ssh.verify as any).mockResolvedValue({
    authenticated: true,
    username: "workspace",
    hostKeyFingerprint: "wrong",
    clientPublicKeyFingerprint: "wrong",
    guestOs: "linux",
    architecture: "amd64",
    scratchWritable: true,
  });
  await expect(f.execution.ready(f.plan, f.inventory(objects))).rejects.toThrow(
    "guest facts mismatch",
  );
});
it("does not claim strong network isolation or platform mounts it cannot deliver", async () => {
  const f = fixture();
  await expect(
    f.execution.create(
      {
        ...f.plan,
        resolved: {
          ...f.plan.resolved,
          network: {
            ...f.plan.resolved.network,
            mode: "isolated_vm",
            verificationRequired: true,
          },
        },
      },
      f.journal,
    ),
  ).rejects.toThrow("existing trusted network");
  expect(f.runtime.reconcile).not.toHaveBeenCalled();
});

it("keeps safe reasons for runtime resolution and native inventory failures", async () => {
  const f = fixture();
  const observe = { ...f.plan, executionPhase: "observe" as const };
  (f.options.resolveRuntime as any).mockRejectedValue(
    Error("secret path E:\\private\\runtime and token=secret"),
  );
  expect(await f.execution.inspect(observe)).toEqual({
    presence: "unknown",
    reason: "runtime_resolution_failed",
  });

  const g = fixture();
  (g.runtime.inspect as any).mockRejectedValue(
    Error("secret credential and E:\\private\\runtime"),
  );
  expect(await g.execution.inspect(observe)).toEqual({
    presence: "unknown",
    reason: "native_inventory_failed",
  });
});

it("preserves runtime identity mismatch and native incomplete outcomes", async () => {
  const f = fixture();
  f.setObservation({
    ...f.observation,
    identity: { ...f.plan.identity, allocationId: "other" },
  });
  expect(
    await f.execution.inspect({ ...f.plan, executionPhase: "observe" }),
  ).toEqual({ presence: "unknown", reason: "runtime_identity_mismatch" });

  const g = fixture();
  g.setObservation({
    ...g.observation,
    presence: "unknown",
    inventoryComplete: false,
  });
  expect(
    await g.execution.inspect({ ...g.plan, executionPhase: "observe" }),
  ).toEqual({ presence: "unknown", reason: "native_inventory_incomplete" });
});

it("identifies access, endpoint, SSH, and final native recheck failures", async () => {
  const observe = (plan: ProvisionPlan) => ({
    ...plan,
    executionPhase: "observe" as const,
  });
  const readyFixture = async () => {
    const f = fixture();
    const resources = await f.execution.create(f.plan, f.journal);
    await f.execution.ready(f.plan, f.inventory(resources));
    return f;
  };

  const native = await readyFixture();
  native.setObservation({
    ...native.observation,
    vm: { ...native.observation.vm!, cpus: 3 },
  });
  expect(await native.execution.inspect(observe(native.plan))).toMatchObject({
    presence: "unknown",
    reason: "native_facts_unverified",
  });

  const access = await readyFixture();
  access.setObservation({
    ...access.observation,
    bootstrapReceipt: {
      ...access.observation.bootstrapReceipt!,
      account: "changed-account",
    },
  });
  expect(await access.execution.inspect(observe(access.plan))).toMatchObject({
    presence: "unknown",
    reason: "access_facts_changed",
  });

  const endpoint = await readyFixture();
  const relayRuntime = await endpoint.options.resolveRuntime(endpoint.plan);
  (endpoint.options.resolveRuntime as any).mockResolvedValue({
    ...relayRuntime,
    sshRelay: {},
  });
  expect(
    await endpoint.execution.inspect(observe(endpoint.plan)),
  ).toMatchObject({
    presence: "unknown",
    reason: "ssh_endpoint_failed",
  });

  const ssh = await readyFixture();
  (ssh.options.ssh.verify as any).mockRejectedValue(
    Error("private key contents must not escape"),
  );
  expect(await ssh.execution.inspect(observe(ssh.plan))).toMatchObject({
    presence: "unknown",
    reason: "ssh_verification_failed",
  });

  const final = await readyFixture();
  (final.runtime.inspect as any)
    .mockResolvedValueOnce(final.observation)
    .mockRejectedValueOnce(Error("private native path"));
  expect(await final.execution.inspect(observe(final.plan))).toMatchObject({
    presence: "unknown",
    reason: "final_native_recheck_failed",
  });
});

it("returns healthy after all read-only native, access, SSH, and final checks pass", async () => {
  const f = fixture();
  const resources = await f.execution.create(f.plan, f.journal);
  await f.execution.ready(f.plan, f.inventory(resources));
  expect(
    await f.execution.inspect({ ...f.plan, executionPhase: "observe" }),
  ).toMatchObject({
    presence: "present",
    integrity: { state: "healthy" },
    accessEndpointUpdate: { host: "192.0.2.10", port: 22 },
  });
});

it("keeps a cold guest with an unconfirmed tool mount recoverable without changing it in observe", async () => {
  const f = fixture();
  const toolDisk = {
    digest: "sha256:" + "a".repeat(64),
    mode: "read_only" as const,
  };
  const plan = { ...f.plan, resources: { ...f.plan.resources, toolDisk } };
  await f.execution.create(plan, f.journal);
  f.setObservation({
    ...f.observation,
    bootstrapStatus: "unknown",
    reason: "guest_tool_volume_unconfirmed",
  });
  expect(
    await f.execution.inspect({ ...plan, executionPhase: "observe" }),
  ).toEqual({
    presence: "unknown",
    reason: "storage_evidence_unverified",
  });
  expect(f.runtime.bootstrapApply).not.toHaveBeenCalled();
  expect(f.runtime.stop).not.toHaveBeenCalled();
});

it("recovers the exact journaled VM's disks when native inventory proves the VM is gone", async () => {
  const f = fixture();
  const objects = await f.execution.create(f.plan, f.journal);
  const [vm] = objects;
  if (!vm) throw Error("Expected an owned VM");
  const cleanup = { ...f.cleanup, cleanupResources: [vm] };
  const orphaned = {
    identity: f.plan.identity,
    presence: "unknown",
    inventoryComplete: true,
    bootstrapStatus: "not_implemented",
    reason: "owned_files_remain",
  } satisfies HyperVInspection;
  f.setObservation({ ...orphaned, inventoryComplete: false });
  expect(await f.execution.inspect(cleanup)).toMatchObject({
    presence: "unknown",
  });
  await expect(f.execution.revokeStop(cleanup)).rejects.toThrow(
    "Hyper-V stop is not confirmed",
  );
  await expect(f.execution.destroy(cleanup, vm)).rejects.toThrow(
    "Hyper-V cleanup native identity unknown",
  );
  expect(f.runtime.destroy).not.toHaveBeenCalled();

  f.setObservation(orphaned);
  expect(await f.execution.inspect(f.cleanup)).toMatchObject({
    presence: "unknown",
  });
  expect(await f.execution.inspect(cleanup)).toMatchObject({
    presence: "present",
    evidence: { objects: [vm] },
  });
  expect(f.runtime.inspect).toHaveBeenLastCalledWith(cleanup.identity, vm.id);
  await expect(f.execution.revokeStop(cleanup)).resolves.toBeUndefined();
  expect(f.runtime.destroy).not.toHaveBeenCalled();
  expect((await f.execution.destroy(cleanup, vm)).presence).toBe("absent");
  expect(f.runtime.destroy).toHaveBeenCalledOnce();
  expect(f.runtime.destroy).toHaveBeenCalledWith(
    cleanup.identity,
    vm.id,
    undefined,
  );
});
it("refreshes explicit ready integrity over existing SSH material and does not mint keys", async () => {
  const f = fixture();
  const objects = await f.execution.create(f.plan, f.journal);
  await f.execution.ready(f.plan, f.inventory(objects));
  const issued = (f.options.accessMaterials.getOrCreate as any).mock.calls
    .length;
  expect(
    await f.execution.inspect({ ...f.plan, executionPhase: "observe" }),
  ).toMatchObject({
    presence: "present",
    integrity: { state: "healthy" },
    accessEndpointUpdate: { host: "192.0.2.10" },
  });
  expect((f.options.accessMaterials.getOrCreate as any).mock.calls.length).toBe(
    issued,
  );
  (f.options.ssh.verify as any).mockRejectedValue(Error("offline"));
  expect(
    (await f.execution.inspect({ ...f.plan, executionPhase: "observe" }))
      .presence,
  ).toBe("unknown");
});

it("distinguishes an observed stopped VM from an uncertain SSH connection, and keeps observe read-only", async () => {
  const f = fixture();
  await f.execution.create(f.plan, f.journal);
  await f.runtime.stop();
  expect(
    await f.execution.inspect({ ...f.plan, executionPhase: "observe" }),
  ).toMatchObject({
    presence: "present",
    integrity: { state: "lost", reason: "native_vm_not_running" },
  });
  const calls = f.runtime.reconcile.mock.calls.length;
  await expect(
    f.execution.create({ ...f.plan, executionPhase: "observe" }, f.journal),
  ).rejects.toThrow();
  expect(f.runtime.reconcile.mock.calls.length).toBe(calls);
});

it("probes and delivers the relay endpoint, refreshes it after recovery, then closes it on exact cleanup", async () => {
  const f = fixture();
  const resolved = await f.options.resolveRuntime(f.plan);
  vi.mocked(f.options.resolveRuntime).mockResolvedValue({
    ...resolved,
    sshRelay: {
      host: "192.0.2.100",
      username: "maint",
      hostKeyFingerprint: "SHA256:" + "a".repeat(43),
      passwordSecretRef: "secret:fixture",
    },
  });
  const endpoints = {
    ensure: vi.fn(async () => ({ host: "127.0.0.1", port: 41001 })),
    close: vi.fn(async () => undefined),
  };
  const execution = new HyperVExecutionProvider({
    ...f.options,
    endpoints,
  });
  const objects = await execution.create(f.plan, f.journal);
  expect(
    (await execution.ready(f.plan, f.inventory(objects))).access,
  ).toMatchObject({ host: "127.0.0.1", port: 41001 });
  expect(f.options.ssh.verify).toHaveBeenLastCalledWith(
    expect.objectContaining({ host: "127.0.0.1", port: 41001 }),
  );
  expect(endpoints.ensure).toHaveBeenLastCalledWith(
    expect.objectContaining({
      vmId: objects[0]!.id,
      guestHost: "192.0.2.10",
      identity: f.plan.identity,
    }),
  );
  endpoints.ensure.mockResolvedValue({ host: "127.0.0.1", port: 41002 });
  expect(
    await execution.inspect({ ...f.plan, executionPhase: "observe" }),
  ).toMatchObject({
    integrity: { state: "healthy" },
    accessEndpointUpdate: { host: "127.0.0.1", port: 41002 },
  });
  await expect(execution.revokeStop(f.plan)).rejects.toThrow(
    "durable operation",
  );
  expect(endpoints.close).not.toHaveBeenCalled();
  await execution.revokeStop(f.cleanup);
  await execution.destroy(f.cleanup, objects[0]!);
  expect(endpoints.close).toHaveBeenCalledWith(f.cleanup.identity);
});
it("does not publish access when the configured remote relay is unavailable", async () => {
  const f = fixture();
  const resolved = await f.options.resolveRuntime(f.plan);
  vi.mocked(f.options.resolveRuntime).mockResolvedValue({
    ...resolved,
    sshRelay: {
      host: "192.0.2.100",
      username: "maint",
      hostKeyFingerprint: "SHA256:" + "a".repeat(43),
      passwordSecretRef: "secret:fixture",
    },
  });
  const objects = await f.execution.create(f.plan, f.journal);
  await expect(f.execution.ready(f.plan, f.inventory(objects))).rejects.toThrow(
    "relay transport is not configured",
  );
  expect(f.options.ssh.verify).not.toHaveBeenCalled();
});

const guestProject = {
  ticketId: "00000000-0000-4000-8000-000000000123",
  networkId: "00000000-0000-4000-8000-000000000124",
};

it("does not enroll ordinary NAT or pass an unsupported guest through to Hyper-V", async () => {
  const plain = fixture("linux", "tenant");
  const guestNetwork = vi.fn();
  const resources = await plain.dispatcher.create(plain.plan, {
    ...plain.journal,
    guestNetwork,
  });
  await plain.dispatcher.ready(plain.plan, plain.inventory(resources));
  expect(guestNetwork).not.toHaveBeenCalled();
  expect(plain.runtime.reconcile.mock.calls[0]![0]).not.toHaveProperty(
    "linuxProjectOwner",
  );
  const windows = fixture("windows", "tenant");
  await expect(
    windows.dispatcher.create(
      { ...windows.plan, guestProject },
      { ...windows.journal, guestNetwork },
    ),
  ).rejects.toThrow();
  expect(windows.runtime.reconcile).not.toHaveBeenCalled();
  const linux = fixture("linux", "tenant");
  await expect(
    linux.dispatcher.create({ ...linux.plan, guestProject }, linux.journal),
  ).rejects.toThrow("authority missing");
  expect(linux.runtime.reconcile).not.toHaveBeenCalled();
});

// The Windows runtime and guest response are fixtures. The SSH transport,
// fingerprints, provider, dispatcher, and one-attempt boundary are real.
it("authenticates a Linux project over loopback SSH and never re-enrolls an observed guest", async () => {
  const f = fixture("linux", "tenant");
  const plan = { ...f.plan, guestProject };
  const peer = {
    address: "100.82.2.3",
    publicKey: "original-public-key",
    fqdn:
      "h-" + guestProject.ticketId.replaceAll("-", "") + ".netbird.selfhosted",
  };
  const frames: Array<{ owner: string; setupKey?: string | undefined }> = [];
  let wrongOwner = false;
  const currentOwner = () =>
    (f.runtime.reconcile.mock.calls.at(-1)![0] as HyperVRequest)
      .linuxProjectOwner!;
  const { commands, endpoint, close } = await guestChannel(
    f.host.privateKey,
    () => f.client.publicKey,
    () => (wrongOwner ? "wrong-owner" : currentOwner()),
    (body) => {
      frames.push(body);
      return peer;
    },
  );
  try {
    const resolved = await f.options.resolveRuntime(plan);
    vi.mocked(f.options.resolveRuntime).mockResolvedValue({
      ...resolved,
      sshRelay: relayProfile,
    });
    const execution = new HyperVExecutionProvider({
      ...f.options,
      endpoints: {
        ensure: async () => endpoint,
        close: async () => {},
      },
    });
    const dispatcher = new ExecutionProviderDispatcher({ hyperv: execution }, [
      "hyperv",
    ]);
    const grant = {
      origin: "https://guest.invalid",
      hostname: "h-" + guestProject.ticketId.replaceAll("-", ""),
      setupKey: "ephemeral-only",
      confirm: vi.fn(async () => {}),
    };
    const guestNetwork = vi.fn(async () => grant);
    const journal = { ...f.journal, guestNetwork };
    wrongOwner = true;
    await expect(dispatcher.create(plan, journal)).rejects.toThrow(
      "helper unavailable",
    );
    expect(guestNetwork).not.toHaveBeenCalled();
    expect(journal.reportCreateInventory).not.toHaveBeenCalled();
    wrongOwner = false;
    const objects = await dispatcher.create(plan, journal);
    expect(guestNetwork).toHaveBeenCalledOnce();
    expect(grant.confirm).toHaveBeenCalledWith(peer);
    expect(currentOwner()).toMatch(/^[a-f0-9]{64}$/);
    expect(frames).toEqual([
      {
        owner: currentOwner(),
        origin: grant.origin,
        hostname: grant.hostname,
        setupKey: grant.setupKey,
      },
    ]);
    const inventory = f.inventory(objects);
    expect(journal.reportCreateInventory).toHaveBeenCalledWith(inventory);
    expect(objects[0]?.details).toMatchObject({
      guestProject,
      projectEndpoint: { proof: peer },
    });
    await expect(dispatcher.ready({ ...plan }, inventory)).rejects.toThrow(
      "inventory changed",
    );
    const ready = await dispatcher.ready(plan, inventory);
    await expect(dispatcher.ready(plan, inventory)).rejects.toThrow(
      "inventory changed",
    );
    expect(
      JSON.stringify([
        ready,
        objects,
        f.recorded,
        commands,
        f.runtime.reconcile.mock.calls,
      ]),
    ).not.toContain(grant.setupKey);
    const assertGuestActive = vi.fn(async () => {});
    const observation = {
      ...plan,
      executionPhase: "observe" as const,
      assertGuestActive,
      integritySnapshot: JSON.stringify({
        executionMode: "hyperv",
        objects,
        receipt: ready,
      }),
    };
    expect(await dispatcher.inspect(observation)).toMatchObject({
      integrity: { state: "healthy" },
    });
    expect(frames[1]).toEqual({
      owner: currentOwner(),
      origin: grant.origin,
      hostname: grant.hostname,
    });
    expect(assertGuestActive).toHaveBeenCalledTimes(2);
    expect(
      await dispatcher.inspect({
        ...observation,
        integritySnapshot: undefined,
      }),
    ).toMatchObject({ presence: "unknown" });
    assertGuestActive.mockRejectedValueOnce(Error("revoked"));
    expect(await dispatcher.inspect(observation)).toMatchObject({
      presence: "unknown",
    });
    expect(frames).toHaveLength(2);
    peer.publicKey = "different-public-key";
    expect(await dispatcher.inspect(observation)).toMatchObject({
      presence: "unknown",
    });
    expect(frames[2]).not.toHaveProperty("setupKey");
    expect(guestNetwork).toHaveBeenCalledOnce();
    expect(commands.filter((command) => !command.endsWith(" --check"))).toEqual(
      Array(3).fill(
        "/usr/bin/python3 -I /usr/local/libexec/hitchlet-project.py",
      ),
    );
    await dispatcher.revokeStop({ ...f.cleanup, guestProject });
    expect(
      await dispatcher.destroy({ ...f.cleanup, guestProject }, objects[0]!),
    ).toMatchObject({ presence: "absent" });
  } finally {
    await close();
  }
});
