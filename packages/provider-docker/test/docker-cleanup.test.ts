import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RuntimeNetworkCommand,
  RuntimeNetworkResult,
  RuntimeStorageRequest,
  RuntimeStorageResult,
  RuntimeToolPackAction,
} from "@hitchlet/contracts/internal";
import { RuntimeToolPackKind } from "@hitchlet/contracts/internal";
import {
  DockerEngineProvider,
  type DockerImageRelay,
} from "@hitchlet/provider-docker/provider";
import type { DockerEngineRequest } from "../src/docker-transport.js";
import { hashRuntimeNetworkRules } from "@hitchlet/runtime-client";
import type {
  ProvisionPlan,
  OwnedResource,
  CreateEffect,
} from "@hitchlet/execution-contract";

const plan: ProvisionPlan = {
  deadlineMs: Date.now() + 60_000,
  executionPhase: "cleanup",
  identity: {
    installationId: "test-installation",
    allocationId: "test-allocation",
    generation: 1,
    operationId: "create-operation",
    controlVersion: 2,
    purpose: "validation",
    runtimeIdentityId: "test-runtime",
    connectionRevisionId: "frozen-revision",
  },
  artifact: {
    id: "test-artifact",
    ref: `docker.io/example/node@sha256:${"a".repeat(64)}`,
    digest: `sha256:${"a".repeat(64)}`,
  },
  resources: {
    request: { cpuMillis: 1000, memoryMiB: 1000, scratchMiB: 0 },
    limit: { cpuMillis: 1000, memoryMiB: 1000, scratchMiB: 0 },
    scratchEnforcement: "best_effort",
    isolation: "shared_kernel",
    accelerators: [],
  },
  resolved: {
    id: "test-contract",
    contractHash: "b".repeat(64),
    selectionHash: "c".repeat(64),
    mounts: [],
    network: {
      grantId: "test-grant",
      revisionId: "test-network",
      frozenPlatformDenyRevisionId: "test-deny",
      platformDenyRevisionId: "test-deny",
      mode: "isolated_bridge",
      ipv6: "disabled",
      allowedEgress: [],
      allowedIngressSourceCidrs: [],
      managementDenyRules: [],
      enforcement: "docker_iptables",
      verificationRequired: true,
    },
  },
  accessProtocol: "ssh",
  bootstrap: {
    mechanism: "hitchlet-node-ssh-v1",
    contractVersion: "1",
    identityReset: true,
  },
  access: {
    accessProtocols: ["ssh"],
    ports: [22],
    account: "workspace",
    allowedSourceCidrs: [],
    discovery: "docker-published-port",
    readiness: "ssh-public-key-authenticated-fingerprint",
  },
};
const owned = (id: string, kind: OwnedResource["kind"]): OwnedResource => ({
  id,
  kind,
  ownership: "owned",
  identity: plan.identity,
  contractHash: plan.resolved.contractHash,
  evidence: {
    artifactDigest: plan.artifact.digest,
    resourcesHash: "",
    networkHash: "",
    mountsHash: "",
    accessProtocol: "ssh",
  },
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function provider(options?: {
  imageRelay?: DockerImageRelay;
  storageFacts?: (
    request: RuntimeStorageRequest,
  ) => Promise<RuntimeStorageResult>;
  getOrCreate?: () => Promise<{
    privateKey: string;
    publicKey: string;
    fingerprint: string;
    secretRef: string;
  }>;
  ensure?: () => Promise<never>;
  networkInspect?: () => Promise<RuntimeNetworkResult>;
  revoke?: (command: RuntimeNetworkCommand) => Promise<RuntimeNetworkResult>;
  remove?: (command: RuntimeNetworkCommand) => Promise<RuntimeNetworkResult>;
}) {
  const unused = async () => {
    throw new Error("Unexpected access material or network action");
  };
  return new DockerEngineProvider(
    async () => ({
      environmentId: "1",
      ...(options?.imageRelay ? { imageRelay: options.imageRelay } : {}),
      transport: {
        send: ({ path, method, body, headers }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(body === undefined ? {} : { body: body as BodyInit }),
            headers,
          }),
      },
      engineId: "test-engine",
      providerEvidence: { dockerVersion: "29.0.0" },
      agentId: "test-agent",
      controllerEpoch: 1,
      networkCidrBase: "172.30.0.0/16",
      ingressSourceCidrs: [],
      effectiveDenyRevisionId: "test-deny",
      accessHost: "192.0.2.1",
      userlandProxy: false,
      managementDenyRules: [],
      storageFacts:
        options?.storageFacts ??
        (async (request) => ({
          ...request,
          observedAtMs: Date.now(),
          controllerEpoch: 1,
          imageStore: { root: "/var/lib/docker", availableMiB: 100000 },
          mounts: [],
          inventory: null,
        })),
      runtimeNetwork: {
        ensure: options?.ensure ?? unused,
        inspect: options?.networkInspect ?? unused,
        revoke: options?.revoke ?? unused,
        remove: options?.remove ?? unused,
      },
    }),
    { getOrCreate: options?.getOrCreate ?? unused },
  );
}

it("keeps native exit evidence if the container exits while waiting for tools", async () => {
  const execution = provider();
  const workloadId = "fixture-workload";
  const detail = {
    Id: workloadId,
    Config: { Healthcheck: { Test: ["CMD", "/probe"] } },
  };
  const send = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ ...detail, State: { Running: true, Status: "running" } }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...detail,
        State: { Running: false, Status: "exited", ExitCode: 23 },
      }),
    );
  const toolPackAction = vi.fn(async (action: RuntimeToolPackAction) => {
    if (action.kind === RuntimeToolPackKind.Prepare)
      return {
        ...action,
        rootSource: "/runtime/allocations/test-allocation-1",
      };
    throw new Error("The tool session ended before returning its receipt");
  });
  const runtime = {
    engineId: "test-engine",
    transport: { send },
    toolPackAction,
  } as Parameters<DockerEngineProvider["readReadyContainer"]>[1];
  await expect(
    execution["readReadyContainer"](
      {
        ...plan,
        executionPhase: "provision",
        runtimeConfig: { runtimeProfile: { toolSession: { required: [] } } },
      },
      runtime,
      workloadId,
    ),
  ).rejects.toMatchObject({
    pending: false,
    diagnostic: {
      stage: "readiness",
      category: "process_exited",
      exitCode: 23,
    },
  });
  expect(toolPackAction).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(2);
});

describe("Docker partial cleanup recovery", () => {
  it("runs the original provisioning inventory under the live claim without per-request deadlines", async () => {
    const controller = new AbortController();
    const send = vi.fn(async (request: DockerEngineRequest) => {
      if (request.path === "info") return Response.json({ ID: "test-engine" });
      if (request.path === "volumes") return Response.json({ Volumes: [] });
      return Response.json([]);
    });
    const execution = new DockerEngineProvider(
      async () =>
        ({ engineId: "test-engine", transport: { send } }) as ReturnType<
          ConstructorParameters<typeof DockerEngineProvider>[0]
        >,
      {
        getOrCreate: async () => {
          throw new Error("Unexpected access material");
        },
      },
    );
    const provision = {
      ...plan,
      deadlineMs: null,
      executionPhase: "provision" as const,
      provisionClaim: {
        signal: controller.signal,
        renew: async () => Date.now() + 60000,
      },
    };
    await expect(execution.inspect(provision)).resolves.toMatchObject({
      presence: "absent",
    });
    expect(send.mock.calls.map(([request]) => request.path)).toEqual([
      "info",
      "containers/json?all=true",
      "networks",
      "volumes",
    ]);
    for (const [request] of send.mock.calls) {
      expect(request.signal).toBe(controller.signal);
      expect(request.timeoutMs).toBeUndefined();
    }
  });
  it("keeps read-only Docker inventory and its final identity check on the audit signal", async () => {
    const controller = new AbortController();
    const send = vi.fn(async (request: DockerEngineRequest) => {
      if (request.path === "info")
        return Response.json({ ID: "test-engine", ServerVersion: "test" });
      if (request.path === "volumes") return Response.json({ Volumes: [] });
      return Response.json([]);
    });
    const resolve = vi.fn(async () => ({
      engineId: "test-engine",
      providerEvidence: { dockerVersion: "test" },
      transport: { send },
    })) as unknown as ConstructorParameters<typeof DockerEngineProvider>[0];
    const provider = new DockerEngineProvider(resolve, {
      getOrCreate: async () => {
        throw new Error("Unexpected access material");
      },
    });
    await expect(
      provider.inspect({
        ...plan,
        deadlineMs: null,
        executionPhase: "observe",
        observationClaim: {
          signal: controller.signal,
          renew: async () => Date.now() + 30_000,
        },
      }),
    ).resolves.toMatchObject({ presence: "absent" });
    expect(resolve).toHaveBeenCalledOnce();
    expect(send.mock.calls.map(([request]) => request.path)).toEqual([
      "info",
      "containers/json?all=true",
      "networks",
      "volumes",
      "info",
    ]);
    for (const [request] of send.mock.calls) {
      expect(request.signal).toBe(controller.signal);
      expect(request.timeoutMs).toBeUndefined();
    }
  });
  it("requires separate network and tool-root receipts before settling a missing parent", async () => {
    const confirm = vi.fn(async () => ["shared-storage-grant"]);
    const original = { ...plan.identity, purpose: "tenant" as const };
    const parentVm = {
      identity: { ...original, allocationId: "parent" },
      nativeVmId: "original-vm",
    };
    const hostBridge = {
      ...owned("independent-bridge", "network_policy"),
      identity: original,
      details: {
        networkName: "owned-network",
        networkSubnet: "172.30.2.0/24",
        bridgeGateway: "172.30.2.1",
      },
    };
    let verifyNetwork = false;
    let releaseTools = false;
    const unused = async (): Promise<never> => {
      throw new Error("Do not dial the lost Docker Engine");
    };
    const remove = vi.fn(
      async (
        command: Extract<RuntimeNetworkCommand, { kind: "network.remove" }>,
      ): Promise<RuntimeNetworkResult> => ({
        commandId: command.commandId,
        operationId: command.operationId,
        allocationId: command.allocationId,
        generation: command.generation,
        nativeEngineId: "test-engine",
        status: verifyNetwork ? "removed" : "unknown",
        rulesetHash: null,
        verifiedAt: new Date().toISOString(),
      }),
    );
    const release = vi.fn(
      async (action: RuntimeToolPackAction): Promise<RuntimeToolPackResult> => {
        if (!releaseTools) throw new Error("External tool storage remains");
        if (action.kind !== RuntimeToolPackKind.Release)
          throw new Error("Expected a tool-root release");
        return action;
      },
    );
    const execution = new DockerEngineProvider(
      unused,
      { getOrCreate: unused },
      Date.now,
      undefined,
      async () => ({
        parentVm,
        externalRuntime: () => ({
          engineId: "test-engine",
          agentId: "test-agent",
          controllerEpoch: 1,
          networkCidrBase: "172.30.0.0/16",
          effectiveDenyRevisionId: "test-deny",
          userlandProxy: false,
          managementDenyRules: [],
          runtimeNetwork: {
            remove,
            revoke: unused,
            inspect: unused,
            ensure: unused,
          },
          toolPackAction: release,
        }),
        confirmStorageAndAuthorization: confirm,
      }),
    );
    const candidate = {
      ...plan,
      identity: original,
      runtimeConfig: { runtimeProfile: { toolPacksEnabled: true } },
      cleanupResources: [hostBridge],
    };
    await expect(execution.reconcileMissingParent(candidate)).rejects.toThrow(
      "network evidence",
    );
    expect(release).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    verifyNetwork = true;
    await expect(execution.reconcileMissingParent(candidate)).rejects.toThrow(
      "External tool storage remains",
    );
    expect(confirm).not.toHaveBeenCalled();
    releaseTools = true;
    await expect(
      execution.reconcileMissingParent(candidate),
    ).resolves.toMatchObject({
      parentVm,
      network: "verified_external",
      storage: {
        sharedGrantIds: ["shared-storage-grant"],
        toolRoot: "verified_external",
      },
      authorization: "revoked",
      destructionReceipts: [
        { kind: "network_policy", networkRules: "removed" },
      ],
    });
    expect(remove).toHaveBeenCalledTimes(3);
    expect(confirm).toHaveBeenCalledOnce();
  });
  it("never sends persistent references to any delete transport", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      provider().destroy(plan, {
        ...owned("persistent", "storage_reference"),
        ownership: "reference",
      }),
    ).rejects.toThrow("never destroy");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("lets Docker attempt creation and reports a real ENOSPC without reading an unrelated disk sample", async () => {
    const storageFacts = vi
      .fn()
      .mockRejectedValue(new Error("an unrelated disk sample is missing"));
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname.split("/docker/")[1];
      if (path === "networks/create")
        return Response.json(
          { message: "no space left on device" },
          { status: 500 },
        );
      if (path === "containers/json" || path === "networks")
        return Response.json([]);
      if (path === "volumes") return Response.json({ Volumes: [] });
      return Response.json({ ID: "test-engine", ServerVersion: "29.0.0" });
    });
    vi.stubGlobal("fetch", fetcher);
    const execution = provider({
      storageFacts,
      getOrCreate: async () => ({
        privateKey: "fixture-private",
        publicKey: "fixture-public",
        fingerprint: "fixture-fingerprint",
        secretRef: "secret:fixture",
      }),
    });
    await expect(
      execution.create(plan, {
        beforeCreate: async () => {},
        recordCreated: async () => {},
      }),
    ).rejects.toMatchObject({
      diagnostic: { reasonCode: "runtime_disk_full", statusCode: 500 },
    });
    expect(storageFacts).not.toHaveBeenCalled();
  });
  it.each(["container", "volume"] as const)(
    "accepts journaled %s absence from a complete same-Engine inventory while the network remains",
    async (kind) => {
      const fetcher = vi.fn(
        async () =>
          new Response(JSON.stringify({ ID: "test-engine" }), { status: 200 }),
      );
      vi.stubGlobal("fetch", fetcher);
      const execution = provider();
      vi.spyOn(execution, "inspect").mockResolvedValue({
        presence: "present",
        evidence: {
          completeness: "complete",
          runtime: plan.identity,
          identity: plan.identity,
          objects: [owned("remaining-network", "network_policy")],
        },
      });
      const receipt = await execution.destroy(
        plan,
        owned("already-deleted", kind),
      );
      expect(receipt).toMatchObject({
        resourceId: "already-deleted",
        kind,
        presence: "absent",
        networkRules: "not_applicable",
        runtime: { connectionRevisionId: "frozen-revision" },
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(String(fetcher.mock.calls[0]?.[0])).toContain("/docker/info");
    },
  );
  it("deletes the same native container after its bridge address changes", async () => {
    const id = "original-container";
    const name = "/hitchlet-test-allocation-1";
    const labels = {
      "io.hitchlet.purpose": plan.identity.purpose,
      "io.hitchlet.installation": plan.identity.installationId,
      "io.hitchlet.runtime": plan.identity.runtimeIdentityId,
      "io.hitchlet.allocation": plan.identity.allocationId,
      "io.hitchlet.generation": String(plan.identity.generation),
      "io.hitchlet.operation": plan.identity.operationId,
      "io.hitchlet.contract": plan.resolved.contractHash,
    };
    const deleted: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        if (pathname === "/docker/info")
          return Response.json({ ID: "test-engine" });
        if (pathname === "/docker/containers/json")
          return Response.json([{ Id: id, Names: [name], Labels: labels }]);
        if (pathname === "/docker/networks") return Response.json([]);
        if (pathname === "/docker/volumes")
          return Response.json({ Volumes: [] });
        if (pathname === `/docker/containers/${id}/json`)
          return Response.json({
            Id: id,
            Name: name,
            Config: { Labels: labels },
            NetworkSettings: { IPAddress: "172.30.2.19" },
          });
        if (init?.method === "DELETE") {
          deleted.push(pathname);
          return new Response(null, { status: 204 });
        }
        throw new Error("Unexpected Docker request " + pathname);
      }),
    );
    await expect(
      provider().destroy(plan, {
        ...owned(id, "container"),
        details: { ipv4: "172.30.2.4" },
      }),
    ).resolves.toMatchObject({ resourceId: id, presence: "absent" });
    expect(deleted).toEqual([`/docker/containers/${id}`]);
  });

  it("keeps unknown inventory and wrong Engine identity blocked instead of treating either as absence", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ID: "test-engine" }), { status: 200 }),
      ),
    );
    const execution = provider();
    vi.spyOn(execution, "inspect").mockResolvedValue({
      presence: "unknown",
      reason: "inventory_incomplete",
    });
    await expect(
      execution.destroy(plan, owned("journaled-container", "container")),
    ).rejects.toThrow("ownership is unknown");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ID: "different-engine" }), {
            status: 200,
          }),
      ),
    );
    await expect(
      provider().destroy(plan, owned("journaled-container", "container")),
    ).rejects.toThrow("different Docker Engine");
  });
  it("ignores another allocation's same-installation inventory but treats this allocation's conflicting owner labels as unknown", async () => {
    const expectedName = "hitchlet-test-allocation-1";
    const sharedLabels = {
      "io.hitchlet.purpose": "validation",
      "io.hitchlet.installation": plan.identity.installationId,
      "io.hitchlet.runtime": plan.identity.runtimeIdentityId,
      "io.hitchlet.generation": String(plan.identity.generation),
      "io.hitchlet.operation": plan.identity.operationId,
      "io.hitchlet.contract": plan.resolved.contractHash,
    };
    const fetcher = vi.fn(async (input: URL) => {
      const url = new URL(String(input));
      const path = (url.pathname.split("/docker/")[1] ?? "") + url.search;
      const json = (value: unknown) =>
        new Response(JSON.stringify(value), { status: 200 });
      if (path === "info") return json({ ID: "test-engine" });
      if (path === "containers/json?all=true" || path === "networks")
        return json([]);
      if (path === "volumes")
        return json({
          Volumes: [
            {
              Name: "hitchlet-other-allocation-1-workspace",
              Labels: {
                ...sharedLabels,
                "io.hitchlet.allocation": "other-allocation",
              },
            },
          ],
        });
      throw new Error(`Unexpected inventory request ${path}`);
    });
    vi.stubGlobal("fetch", fetcher);
    expect(await provider().inspect(plan)).toMatchObject({
      presence: "absent",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL) => {
        const url = new URL(String(input));
        const path = (url.pathname.split("/docker/")[1] ?? "") + url.search;
        const json = (value: unknown) =>
          new Response(JSON.stringify(value), { status: 200 });
        if (path === "info") return json({ ID: "test-engine" });
        if (path === "containers/json?all=true" || path === "networks")
          return json([]);
        if (path === "volumes")
          return json({
            Volumes: [
              {
                Name: `${expectedName}-workspace`,
                Labels: {
                  ...sharedLabels,
                  "io.hitchlet.allocation": plan.identity.allocationId,
                  "io.hitchlet.installation": "different-installation",
                },
              },
            ],
          });
        throw new Error(`Unexpected inventory request ${path}`);
      }),
    );
    expect(await provider().inspect(plan)).toMatchObject({
      presence: "unknown",
      reason: "inventory_incomplete",
    });
  });
  it.each(["docker"] as const)(
    "blocks create and ready on live %s version drift while same-Engine cleanup remains available",
    async (drift) => {
      const mutations: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL, init?: RequestInit) => {
          const url = new URL(String(input));
          if (init?.method !== "GET") mutations.push(url.pathname);
          return new Response(
            JSON.stringify(
              url.pathname === "/api/system/version"
                ? { ServerVersion: drift === "docker" ? "2.46.0" : "2.45.2" }
                : {
                    ID: "test-engine",
                    ServerVersion: drift === "docker" ? "30.0.0" : "29.0.0",
                  },
            ),
            { status: 200 },
          );
        }),
      );
      const execution = provider();
      const inventory = {
        completeness: "complete" as const,
        runtime: plan.identity,
        identity: plan.identity,
        objects: [],
      };
      await expect(
        execution.create(
          { ...plan, executionPhase: "provision" },
          { recordCreated: async () => {} },
        ),
      ).rejects.toThrow("version differs");
      await expect(execution.ready(plan, inventory)).rejects.toThrow(
        "version differs",
      );
      vi.spyOn(execution, "inspect").mockResolvedValue({
        presence: "absent",
        evidence: inventory,
      });
      await expect(
        execution.destroy(plan, owned("already-deleted", "container")),
      ).resolves.toMatchObject({ presence: "absent" });
      expect(mutations).toEqual([]);
    },
  );
  it.each([
    ["application/vnd.docker.distribution.manifest.v2+json", "direct-warm"],
    ["application/vnd.oci.image.index.v1+json", "direct-cold"],
    ["application/vnd.oci.image.index.v1+json", "relay"],
  ])(
    "journals native creates with stable ownership using %s via %s",
    async (mediaType, route) => {
      const relayedRef =
        "127.144.80.1:49951/hitchlet/fixture@" + plan.artifact.digest;
      const selectedRef = route === "relay" ? relayedRef : plan.artifact.ref;
      let pulled = route === "direct-warm";
      let relayOpen = false;
      const imageCalls: string[] = [];
      const effects: CreateEffect[] = [];
      const records: OwnedResource[] = [];
      let containerBody: Record<string, unknown> = {};
      let labels: Record<string, unknown> = {};
      const networkId = "a".repeat(64),
        name = "hitchlet-test-allocation-1";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL, init?: RequestInit) => {
          const url = new URL(String(input)),
            path = url.pathname.split("/docker/")[1] ?? "",
            method = init?.method ?? "GET";
          const json = (value: unknown) =>
            new Response(JSON.stringify(value), { status: 200 });
          if (url.pathname === "/api/system/version")
            return json({ ServerVersion: "2.45.2" });
          if (path === "info")
            return json({
              ID: "test-engine",
              Architecture: "amd64",
              ServerVersion: "29.0.0",
            });
          if (path === "containers/json" || path === "networks")
            return json([]);
          if (path === "volumes") return json({ Volumes: [] });
          if (path.startsWith("distribution/")) {
            imageCalls.push(decodeURIComponent(path));
            if (
              decodeURIComponent(path).includes(relayedRef) !==
              (route === "relay")
            )
              return Response.json(
                {
                  message:
                    'Get "https://registry-1.docker.io/v2/": dial tcp 192.0.2.1:443: connect: connection refused',
                },
                { status: 500 },
              );
            if (route === "relay") expect(relayOpen).toBe(true);
            return json({
              Descriptor: {
                digest: plan.artifact.digest,
                mediaType,
              },
              Platforms: [
                { architecture: "unknown", os: "unknown" },
                { architecture: "amd64", os: "linux" },
              ],
            });
          }
          if (path === "images/create") {
            imageCalls.push(path + " " + url.searchParams.get("fromImage"));
            expect(relayOpen).toBe(route === "relay");
            expect(url.searchParams.get("fromImage")).toBe(selectedRef);
            pulled = true;
            return new Response('{"status":"done"}\n');
          }
          if (path.startsWith("images/")) {
            imageCalls.push(decodeURIComponent(path));
            if (
              !pulled ||
              decodeURIComponent(path) !== "images/" + selectedRef + "/json"
            )
              return Response.json(
                { message: "no such image" },
                { status: 404 },
              );
            return json({
              Id: "image-id",
              RepoDigests: [selectedRef],
              Architecture: "amd64",
              Os: "linux",
            });
          }
          if (
            method === "POST" &&
            ["networks/create", "volumes/create", "containers/create"].includes(
              path,
            )
          ) {
            const kind = path.startsWith("networks")
              ? "network_policy"
              : path.startsWith("volumes")
                ? "volume"
                : "container";
            labels = JSON.parse(String(init!.body)).Labels;
            const effect = effects.find((item) => item.kind === kind);
            expect(effect).toBeDefined();
            expect(effect!.requestHash).toMatch(/^[a-f0-9]{64}$/);
            if (kind === "container") {
              containerBody = JSON.parse(String(init!.body));
              expect(url.searchParams.get("name")).toBe(name);
              return json({ Id: "container-id" });
            }
            return kind === "network_policy"
              ? json({ Id: networkId })
              : json({ Name: `${name}-workspace` });
          }
          if (method === "PUT" && path.includes("/archive")) return json({});
          if (path === `networks/${networkId}`)
            return json({
              Id: networkId,
              Name: name,
              Labels: labels,
              Options: { "com.docker.network.bridge.name": "br-aaaaaaaaaaaa" },
              IPAM: {
                Config: [{ Subnet: "172.30.1.0/24", Gateway: "172.30.1.1" }],
              },
            });
          if (path === `volumes/${name}-workspace`)
            return json({ Name: `${name}-workspace`, Labels: labels });
          if (path === "containers/container-id/json")
            return json({
              Id: "container-id",
              Name: `/${name}`,
              Config: containerBody,
              HostConfig: containerBody.HostConfig,
              State: { Running: false },
              NetworkSettings: { Ports: {} },
            });
          throw new Error(`Unexpected fixture request ${method} ${path}`);
        }),
      );
      const execution = provider({
        imageRelay: {
          reference: () => relayedRef,
          withRegistry: async (_target, _signal, use) => {
            expect(route).toBe("relay");
            relayOpen = true;
            try {
              return await use(relayedRef);
            } finally {
              relayOpen = false;
            }
          },
        },
        getOrCreate: async () => ({
          privateKey: "private-fixture",
          publicKey: "public-fixture",
          fingerprint: "test-fingerprint",
          secretRef: "test-secret",
        }),
        ensure: async () => {
          throw new Error("stop after fixed creates");
        },
      });
      await expect(
        execution.create(
          {
            ...plan,
            executionPhase: "provision",
            deadlineMs: Date.now() + 60_000,
          },
          {
            beforeCreate: async (effect) => {
              effects.push(effect);
            },
            recordCreated: async (item) => {
              records.push(item);
            },
          },
        ),
      ).rejects.toThrow("stop after fixed creates");
      expect(relayOpen).toBe(false);
      if (route === "direct-cold") {
        expect(imageCalls).toEqual([
          "distribution/" + plan.artifact.ref + "/json",
          "images/" + plan.artifact.ref + "/json",
          "images/create " + plan.artifact.ref,
          "distribution/" + plan.artifact.ref + "/json",
          "images/" + plan.artifact.ref + "/json",
        ]);
      }
      expect(containerBody.Image).toBe(selectedRef);
      expect(
        (containerBody.Labels as Record<string, string>)[
          "io.hitchlet.artifact.reference"
        ],
      ).toBe(route === "relay" ? plan.artifact.ref : undefined);
      expect(effects.map((e) => [e.kind, e.name])).toEqual([
        ["network_policy", name],
        ["volume", `${name}-workspace`],
        ["container", name],
      ]);
      for (const effect of effects)
        expect(
          records.some(
            (item) =>
              item.kind === effect.kind &&
              item.details?.nativeName === effect.name,
          ),
        ).toBe(true);
      expect(JSON.stringify(effects)).not.toContain("private-fixture");
    },
  );

  it.each(["observe", "cleanup"] as const)(
    "uses the current %s scope to inspect a peer without a provision deadline",
    async (phase) => {
      const name = "hitchlet-test-allocation-1";
      const labels = {
        "io.hitchlet.project.control": "https://192.0.2.1",
        "io.hitchlet.project.mode": "isolated-v1",
        "io.hitchlet.purpose": "validation",
        "io.hitchlet.installation": plan.identity.installationId,
        "io.hitchlet.runtime": plan.identity.runtimeIdentityId,
        "io.hitchlet.allocation": plan.identity.allocationId,
        "io.hitchlet.generation": "1",
        "io.hitchlet.operation": plan.identity.operationId,
        "io.hitchlet.contract": plan.resolved.contractHash,
      };

      const id = "a".repeat(64);
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        calls.push(path);
        if (path.endsWith("/docker/info"))
          return Response.json({ ID: "test-engine", ServerVersion: "29.0.0" });
        if (path.endsWith("/docker/containers/json"))
          return Response.json([
            { Id: id, Names: ["/" + name], Labels: labels },
          ]);
        if (path.endsWith("/docker/containers/" + id + "/json"))
          return Response.json({
            Id: id,
            Name: "/" + name,
            Config: { Labels: labels },
            State: { Running: false },
            HostConfig: { PortBindings: {} },
          });
        return new Response(null, { status: 404 });
      });
      await provider().inspect({
        ...plan,
        executionPhase: phase,
        deadlineMs: null,
      });
      expect(calls).toContain(
        "/docker/containers/hitchlet-peer-" + id + "/json",
      );
      expect(calls).toContain(
        "/docker/containers/hitchlet-wire-" + id + "/json",
      );
    },
  );
  it("treats a bound Agent unknown/null-hash inspection as lost network assurance", async () => {
    const name = "hitchlet-test-allocation-1";
    const labels = {
      "io.hitchlet.purpose": "validation",
      "io.hitchlet.installation": plan.identity.installationId,
      "io.hitchlet.runtime": plan.identity.runtimeIdentityId,
      "io.hitchlet.allocation": plan.identity.allocationId,
      "io.hitchlet.generation": "1",
      "io.hitchlet.operation": plan.identity.operationId,
      "io.hitchlet.contract": plan.resolved.contractHash,
    };
    const containerId = "container-1";
    const volumeName = `${name}-workspace`;
    const hostPort =
      30_000 +
      (createHash("sha256")
        .update(`${plan.identity.allocationId}:${plan.identity.generation}`)
        .digest()
        .readUInt16BE(0) %
        20_000);
    const container = {
      Id: containerId,
      Name: `/${name}`,
      Config: { Labels: labels },
      State: { Running: true, Status: "running" },
      Image: "sha256:local-image",
      HostConfig: {
        NetworkMode: name,
        RestartPolicy: { Name: "no" },
        CpuQuota: 100_000,
        CpuPeriod: 100_000,
        Memory: 1_048_576_000,
        MemorySwap: 1_048_576_000,
        Privileged: false,
        Sysctls: {
          "net.ipv6.conf.all.disable_ipv6": "1",
          "net.ipv6.conf.default.disable_ipv6": "1",
        },
        Binds: [],
        CapDrop: ["ALL"],
        CapAdd: [
          "CHOWN",
          "DAC_OVERRIDE",
          "FOWNER",
          "SETGID",
          "SETUID",
          "SYS_CHROOT",
          "NET_BIND_SERVICE",
        ],
        PortBindings: {
          "22/tcp": [{ HostIp: "0.0.0.0", HostPort: String(hostPort) }],
        },
      },
      Mounts: [
        {
          Destination: "/workspace",
          Type: "volume",
          Name: volumeName,
          RW: true,
        },
      ],
      NetworkSettings: {
        Ports: {
          "22/tcp": [{ HostIp: "0.0.0.0", HostPort: String(hostPort) }],
        },
      },
    };
    const network = {
      Id: "network-1",
      Name: name,
      Labels: labels,
      Options: { "com.docker.network.bridge.name": "br-hitchlet1" },
      IPAM: { Config: [{ Subnet: "172.30.0.0/24", Gateway: "172.30.0.1" }] },
    };
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/system/version")
        return new Response(JSON.stringify({ ServerVersion: "2.45.2" }));
      if (url.pathname.endsWith("/docker/info"))
        return new Response(
          JSON.stringify({
            ID: "test-engine",
            ServerVersion: "29.0.0",
            Architecture: "aarch64",
          }),
        );
      if (url.pathname.endsWith("/docker/containers/json"))
        return new Response(
          JSON.stringify([
            { Id: containerId, Names: [`/${name}`], Labels: labels },
          ]),
        );
      if (url.pathname.endsWith(`/docker/containers/${containerId}/json`))
        return new Response(JSON.stringify(container));
      if (url.pathname.endsWith("/docker/networks"))
        return new Response(
          JSON.stringify([{ Id: "network-1", Name: name, Labels: labels }]),
        );
      if (url.pathname.endsWith("/docker/networks/network-1"))
        return new Response(JSON.stringify(network));
      if (url.pathname.endsWith("/docker/volumes"))
        return new Response(
          JSON.stringify({ Volumes: [{ Name: volumeName, Labels: labels }] }),
        );
      if (url.pathname.endsWith(`/docker/volumes/${volumeName}`))
        return new Response(
          JSON.stringify({ Name: volumeName, Labels: labels }),
        );
      if (url.pathname.includes("/docker/images/"))
        return new Response(
          JSON.stringify({
            Id: "sha256:local-image",
            RepoDigests: [plan.artifact.ref],
            Architecture: "arm64",
            Os: "linux",
          }),
        );
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    const execution = provider({
      networkInspect: async () => ({
        commandId: "command-1",
        operationId: plan.identity.operationId,
        allocationId: plan.identity.allocationId,
        generation: plan.identity.generation,
        nativeEngineId: "test-engine",
        status: "unknown",
        rulesetHash: null,
        verifiedAt: new Date().toISOString(),
      }),
    });

    const inspection = await execution.inspect({
      ...plan,
      executionPhase: "observe",
    });

    expect(inspection).toMatchObject({
      presence: "present",
      integrity: { state: "lost", reason: "NETWORK_GUARANTEE_UNVERIFIED" },
    });
  });

  it("stops exactly owned containers even when Agent revoke is rejected, while keeping cleanup blocked", async () => {
    const labels = {
      "io.hitchlet.purpose": "validation",
      "io.hitchlet.installation": plan.identity.installationId,
      "io.hitchlet.runtime": plan.identity.runtimeIdentityId,
      "io.hitchlet.allocation": plan.identity.allocationId,
      "io.hitchlet.generation": "1",
      "io.hitchlet.operation": plan.identity.operationId,
      "io.hitchlet.contract": plan.resolved.contractHash,
    };
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/docker/info"))
        return new Response(JSON.stringify({ ID: "test-engine" }));
      if (url.pathname.endsWith("/docker/networks/network-1"))
        return new Response(
          JSON.stringify({
            Id: "network-1",
            Name: "hitchlet-test-allocation-1",
            Labels: labels,
            Options: { "com.docker.network.bridge.name": "br-hitchlet1" },
            IPAM: {
              Config: [{ Subnet: "172.30.0.0/24", Gateway: "172.30.0.1" }],
            },
          }),
        );
      if (url.pathname.endsWith("/docker/containers/container-1/json"))
        return new Response(
          JSON.stringify({
            Id: "container-1",
            HostConfig: { PortBindings: {} },
          }),
        );
      if (url.pathname.endsWith("/docker/containers/container-1/stop"))
        return new Response(null, { status: 204 });
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    const execution = provider({
      revoke: async () => {
        throw new Error("Agent cannot verify firewall readback");
      },
    });
    vi.spyOn(execution, "inspect").mockResolvedValue({
      presence: "present",
      evidence: {
        completeness: "complete",
        runtime: plan.identity,
        identity: plan.identity,
        objects: [
          owned("container-1", "container"),
          owned("network-1", "network_policy"),
        ],
      },
    });
    const cleanupPlan = {
      ...plan,
      cleanupResources: [owned("network-1", "network_policy")],
    };

    await expect(execution.revokeStop(cleanupPlan)).rejects.toThrow(
      "Agent cannot verify firewall readback",
    );

    expect(
      fetcher.mock.calls.some(
        ([input, init]) =>
          String(input).includes("/docker/containers/container-1/stop") &&
          init?.method === "POST",
      ),
    ).toBe(true);
  });

  it.each([true, false])(
    "preserves isolated revoke evidence across bridge deletion (present %s)",
    async (present) => {
      const name = "hitchlet-test-allocation-1";
      const labels = {
        "io.hitchlet.purpose": "validation",
        "io.hitchlet.installation": plan.identity.installationId,
        "io.hitchlet.runtime": plan.identity.runtimeIdentityId,
        "io.hitchlet.allocation": plan.identity.allocationId,
        "io.hitchlet.generation": "1",
        "io.hitchlet.operation": plan.identity.operationId,
        "io.hitchlet.contract": plan.resolved.contractHash,
      };

      const network = {
        ...owned("network-1", "network_policy"),
        details: {
          networkName: name,
          networkSubnet: "172.30.0.0/24",
          bridgeGateway: "172.30.0.1",
          bridgeName: "br-hitchlet1",
          isolatedProject: true,
          projectControl: "http://192.0.2.1",
          publishedPorts: [],
        },
      };
      const cleanup = { ...plan, cleanupResources: [network] };
      const steps: string[] = [];
      vi.stubGlobal(
        "fetch",
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = new URL(String(input)).pathname;
          if (path.endsWith("/docker/info"))
            return Response.json({ ID: "test-engine" });
          if (path.endsWith("/docker/networks/network-1") && present) {
            if (init?.method === "DELETE") steps.push("delete");
            return Response.json({
              Id: network.id,
              Name: name,
              Labels: { ...labels, "io.hitchlet.project.mode": "isolated-v1" },
              Options: { "com.docker.network.bridge.name": "br-hitchlet1" },
              IPAM: {
                Config: [{ Subnet: "172.30.0.0/24", Gateway: "172.30.0.1" }],
              },
              Containers: {},
            });
          }
          return new Response("not found", { status: 404 });
        },
      );
      const execution = provider({
        revoke: async (command) => {
          expect(command.plan.isolatedProject).toBe(true);
          steps.push("revoke");
          throw Error("unverified endpoint");
        },
        remove: async (command) => {
          steps.push("remove");
          expect(command.plan.isolatedProject).toBe(true);
          return {
            commandId: command.commandId,
            operationId: command.operationId,
            allocationId: command.allocationId,
            generation: command.generation,
            nativeEngineId: "test-engine",
            status: "removed",
            rulesetHash: null,
            verifiedAt: new Date().toISOString(),
          };
        },
      });
      vi.spyOn(execution, "inspect").mockResolvedValue({
        presence: present ? "present" : "absent",
        evidence: {
          completeness: "complete",
          runtime: plan.identity,
          identity: plan.identity,
          objects: present ? [network] : [],
        },
      } as Awaited<ReturnType<typeof execution.inspect>>);
      if (present)
        await expect(execution.destroy(cleanup, network)).rejects.toThrow(
          "unverified endpoint",
        );
      else
        await expect(
          execution.destroy(cleanup, network),
        ).resolves.toMatchObject({ networkRules: "removed" });
      expect(steps).toEqual(present ? ["revoke"] : ["remove"]);
    },
  );
  it("resumes cleanup with historical ports after containers disappear and Agent revoke rejects", async () => {
    const name = "hitchlet-test-allocation-1";
    const labels = {
      "io.hitchlet.purpose": "validation",
      "io.hitchlet.installation": plan.identity.installationId,
      "io.hitchlet.runtime": plan.identity.runtimeIdentityId,
      "io.hitchlet.allocation": plan.identity.allocationId,
      "io.hitchlet.generation": "1",
      "io.hitchlet.operation": plan.identity.operationId,
      "io.hitchlet.contract": plan.resolved.contractHash,
    };
    const publishedPorts = [
      {
        containerId: "container-1",
        protocol: "tcp" as const,
        hostPort: 30022,
        containerPort: 22,
        hostAddress: "0.0.0.0",
      },
    ];
    const networkResource: OwnedResource = {
      ...owned("network-1", "network_policy"),
      details: {
        networkName: name,
        networkSubnet: "172.30.0.0/24",
        bridgeGateway: "172.30.0.1",
        bridgeName: "br-hitchlet1",
        publishedPorts,
      },
    };
    const containerResource = owned("container-1", "container");
    const networkDetail = {
      Id: "network-1",
      Name: name,
      Labels: labels,
      Options: { "com.docker.network.bridge.name": "br-hitchlet1" },
      IPAM: { Config: [{ Subnet: "172.30.0.0/24", Gateway: "172.30.0.1" }] },
      Containers: { "container-1": { Name: name } },
    };
    const steps: string[] = [];
    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/docker/info"))
          return new Response(JSON.stringify({ ID: "test-engine" }));
        if (
          url.pathname.endsWith("/docker/networks/network-1") &&
          init?.method === "DELETE"
        ) {
          steps.push("docker-network-delete");
          return new Response(null, { status: 204 });
        }
        if (url.pathname.endsWith("/docker/networks/network-1"))
          return new Response(
            JSON.stringify({ ...networkDetail, Containers: {} }),
          );
        if (url.pathname.endsWith("/docker/containers/container-1/json"))
          return new Response(
            JSON.stringify({
              Id: "container-1",
              HostConfig: { PortBindings: {} },
            }),
          );
        if (url.pathname.endsWith("/docker/containers/container-1/stop"))
          return new Response(null, { status: 204 });
        return new Response("not found", { status: 404 });
      },
    );
    vi.stubGlobal("fetch", fetcher);

    const firstProvider = provider({
      revoke: async (command) => ({
        commandId: command.commandId,
        operationId: command.operationId,
        allocationId: command.allocationId,
        generation: command.generation,
        nativeEngineId: "test-engine",
        status: "revoked",
        rulesetHash: hashRuntimeNetworkRules(command.plan, true),
        verifiedAt: new Date().toISOString(),
      }),
    });
    vi.spyOn(firstProvider, "inspect").mockResolvedValue({
      presence: "present",
      evidence: {
        completeness: "complete",
        runtime: plan.identity,
        identity: plan.identity,
        objects: [containerResource, networkResource],
      },
    });
    const cleanupPlan = {
      ...plan,
      cleanupResources: [networkResource, containerResource],
    };
    await firstProvider.revokeStop(cleanupPlan);
    steps.push("container-delete-and-controller-restart");

    const resumedProvider = provider({
      revoke: async (command) => {
        expect(command.plan.publishedPorts).toEqual(publishedPorts);
        steps.push("agent-revoke-rejected");
        throw new Error(
          "HTTP 409: current containers no longer match historical published ports",
        );
      },
      remove: async (command) => {
        expect(command.plan.publishedPorts).toEqual(publishedPorts);
        steps.push("agent-remove-verified");
        return {
          commandId: command.commandId,
          operationId: command.operationId,
          allocationId: command.allocationId,
          generation: command.generation,
          nativeEngineId: "test-engine",
          status: "removed",
          rulesetHash: null,
          verifiedAt: new Date().toISOString(),
        };
      },
    });
    vi.spyOn(resumedProvider, "inspect").mockResolvedValue({
      presence: "present",
      evidence: {
        completeness: "complete",
        runtime: plan.identity,
        identity: plan.identity,
        objects: [networkResource],
      },
    });

    const receipt = await resumedProvider.destroy(cleanupPlan, networkResource);

    expect(receipt).toMatchObject({
      presence: "absent",
      networkRules: "removed",
    });
    expect(steps).toEqual([
      "container-delete-and-controller-restart",
      "agent-revoke-rejected",
      "docker-network-delete",
      "agent-remove-verified",
    ]);
  });
});

describe("native binding inventory during cleanup", () => {
  it.each(["running", "created", "exited"])(
    "preserves every binding while %s",
    async (status) => {
      const name = "hitchlet-test-allocation-1";
      const labels = {
        "io.hitchlet.purpose": "validation",
        "io.hitchlet.installation": plan.identity.installationId,
        "io.hitchlet.runtime": plan.identity.runtimeIdentityId,
        "io.hitchlet.allocation": plan.identity.allocationId,
        "io.hitchlet.generation": "1",
        "io.hitchlet.operation": plan.identity.operationId,
        "io.hitchlet.contract": plan.resolved.contractHash,
      };
      const bindings = {
        "53/udp": [
          { HostIp: "192.0.2.2", HostPort: "30530" },
          { HostIp: "192.0.2.3", HostPort: "30531" },
        ],
        "22/tcp": [{ HostIp: "0.0.0.0", HostPort: "30022" }],
      };
      const network = {
        Id: "net",
        Name: name,
        Labels: labels,
        IPAM: { Config: [{ Subnet: "172.30.0.0/24", Gateway: "172.30.0.1" }] },
      };
      const responses: Record<string, unknown> = {
        info: { ID: "test-engine" },
        "containers/json": [{ Id: "app", Names: ["/" + name], Labels: labels }],
        "containers/app/json": {
          Id: "app",
          Name: "/" + name,
          Config: { Labels: labels },
          HostConfig: { NetworkMode: name, PortBindings: bindings },
          State: { Running: status === "running", Status: status },
          NetworkSettings: {
            Ports:
              status === "running"
                ? bindings
                : status === "created"
                  ? { "53/udp": null }
                  : { "53/tcp": [{ HostIp: "192.0.2.99", HostPort: "30000" }] },
          },
        },
        networks: [network],
        "networks/net": network,
        volumes: { Volumes: [] },
      };
      vi.stubGlobal("fetch", async (input: string) =>
        Response.json(
          responses[new URL(input).pathname.slice("/docker/".length)],
        ),
      );
      const result = await provider().inspect(plan);
      if (result.presence !== "present") throw Error(result.presence);
      expect(
        result.evidence.objects.find((o) => o.kind === "container")?.details
          ?.hostPort,
      ).toBe(status === "running" ? 30530 : null);
      expect(
        result.evidence.objects.find((o) => o.kind === "network_policy")
          ?.details?.publishedPorts,
      ).toEqual([
        {
          containerId: "app",
          protocol: "udp",
          hostAddress: "192.0.2.2",
          containerPort: 53,
          hostPort: 30530,
        },
        {
          containerId: "app",
          protocol: "udp",
          hostAddress: "192.0.2.3",
          containerPort: 53,
          hostPort: 30531,
        },
        {
          containerId: "app",
          protocol: "tcp",
          hostAddress: "0.0.0.0",
          containerPort: 22,
          hostPort: 30022,
        },
      ]);
    },
  );
});
