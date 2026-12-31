import { roleScopes } from "@hitchlet/access";
import { fixtureLogto, fixtureServiceConsumer } from "./fixtures/logto.js";
import { RuntimeAgentResponseError } from "@hitchlet/runtime-client";
// Synthetic Portainer/SSH/Runtime transports; real ordinary Ticket, Provider,
// OperationWorker, migrated SQLite journal and proof readers. No host operations.
import { afterEach, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  ProjectEndpoint,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import { openStorage } from "@hitchlet/sqlite";
import { SQLiteLeaseMonitoring } from "@hitchlet/sqlite/lease-monitoring";
import { leaseProfileReplayWindowMs } from "@hitchlet/contracts/lease-monitoring";
import { SQLiteToolActivationStore } from "@hitchlet/sqlite/tooling";
import { SQLiteProfileStore } from "@hitchlet/sqlite/administration";
import { createTicketService } from "../src/bootstrap/sqlite/tickets.js";
import { createTicketQueries } from "../src/bootstrap/sqlite/queries.js";
import { createOperationWorker } from "../src/bootstrap/sqlite/operation-worker.js";
import { createLeaseService } from "../src/bootstrap/sqlite/leases.js";
import { createConsumerTicketLifecycle } from "../src/bootstrap/sqlite/consumer-ticket-lifecycle.js";
import { createLeaseAccess } from "../src/bootstrap/sqlite/access.js";
import {
  SQLiteAccessMaterialStore,
  SQLiteLeaseAccessReadStore,
} from "@hitchlet/sqlite/access";
import type { AdminService } from "../src/workflows/manage-platform/inventory-admin.js";
import { createInventoryAdmin } from "../src/bootstrap/sqlite/inventory.js";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";
import { HitchletClient } from "@hitchlet/sdk";
import { SQLiteImagePublicationStore } from "@hitchlet/sqlite/images";
import { ImagePublicationService } from "@hitchlet/images";
import {
  TicketReadyInventoryReader,
  TicketCleanupProofReader,
} from "@hitchlet/tickets/fulfillment";
import { SQLiteTicketProofStore } from "@hitchlet/sqlite/tickets";
import { resourceManifest } from "@hitchlet/environments";
import { DockerEngineProvider } from "@hitchlet/provider-docker/provider";
import { DockerCheckoutWorkspaces } from "@hitchlet/provider-docker/checkout-workspaces";
import {
  bindDockerCheckoutRuntime,
  createDockerCheckoutComposition,
} from "../src/bootstrap/providers/runtime/docker-checkout-runtime.js";
import { CheckoutReturnCoordinator } from "../src/workflows/manage-storage/checkout-return.js";
import type {
  RuntimeDockerCheckoutRequest,
  RuntimeDockerCheckoutResult,
} from "@hitchlet/contracts/internal";
import {
  hashRuntimeNetworkRules,
  RuntimeAgentTransportError,
} from "@hitchlet/runtime-client";
import {
  RuntimeToolPackKind,
  runtimeToolCli,
  runtimeToolPackActionSchema,
  runtimeToolPackResultSchema,
  runtimeToolRoot,
} from "@hitchlet/contracts/internal";
import type {
  RuntimeNetworkCommand,
  RuntimeNetworkResult,
  RuntimeStorageResult,
  NetworkDestination,
  ContainerGroup,
  RuntimeToolPackAction,
} from "@hitchlet/contracts/internal";

type ToolSession = NonNullable<
  Extract<
    RuntimeToolPackAction,
    { kind: RuntimeToolPackKind.Prepare }
  >["session"]
>;

/**
 * Builds the same ready proof composition used by the Controller.
 * @param inputs - Isolated Controller storage and clock.
 * @param diagnostic - Optional sink for the rejection being tested.
 * @returns The consumer-ready proof reader.
 */
function readyProofReader(
  inputs: Pick<Awaited<ReturnType<typeof fixture>>, "storage" | "clock">,
  diagnostic?: ConstructorParameters<typeof TicketReadyInventoryReader>[3],
): TicketReadyInventoryReader {
  return new TicketReadyInventoryReader(
    new SQLiteTicketProofStore(inputs.storage),
    resourceManifest,
    inputs.clock,
    diagnostic,
  );
}

/**
 * Builds the same cleanup proof composition used by the Controller.
 * @param inputs - Isolated Controller storage and clock.
 * @returns The consumer cleanup proof reader.
 */
function cleanupProofReader(
  inputs: Pick<Awaited<ReturnType<typeof fixture>>, "storage" | "clock">,
): TicketCleanupProofReader {
  return new TicketCleanupProofReader(
    new SQLiteTicketProofStore(inputs.storage),
    resourceManifest,
    inputs.clock,
  );
}

const probeSsh = vi.fn(async (): Promise<void> => undefined);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function hostKeyArchive() {
  const text = Buffer.from(
    "ssh-ed25519 " +
      Buffer.from("synthetic-host-key").toString("base64") +
      " fixture\n",
  );
  const header = Buffer.alloc(512);
  header.write("ssh_host_ed25519_key.pub");
  header.write(text.length.toString(8).padStart(11, "0"), 124, "ascii");
  return Buffer.concat([header, text, Buffer.alloc(512 - text.length + 1024)]);
}

function dockerTransport(
  artifactRef: string,
  digest: string,
  starts = true,
  gateway?: { artifactRef: string; digest: string },
  faults: {
    loseGatewayCreateResponse: boolean;
    rejectGatewayImage?: boolean;
    gatewayCapabilities?: string[];
    skipProvision?: boolean;
    skipReserve?: boolean;
    dockerBridge?: boolean;
    bridgeIngress?: () => Promise<string | undefined>;
    ignoreIngress?: boolean;
    createdEmptyNetworkId?: boolean;
    createdMissingNetworkId?: boolean;
    createdForeignNetworkId?: boolean;
    networkModeAsId?: boolean;
    wrongNetworkMode?: boolean;
    createdWrongNetworkKey?: boolean;
    startedNetworkId?: "empty" | "foreign";
    startedOutsideAddress?: boolean;
    extraAttachment?: boolean;
    publishedHostPort?: boolean;
    networkDriver?: string;
    manifestFailure?: { status: number; body: string };
    containerFailure?: "create" | "start";
    processExit?: "start" | "readiness";
    processExitMember?: "workload" | "gateway";
    entrypointHealth?: { test: string[]; status: string };
    toolSession?: ToolSession;
    checkoutIntegration?: boolean;
    gatewayMissingTun?: boolean;
    gatewayForwardingDisabled?: boolean;
  } = { loseGatewayCreateResponse: false },
) {
  type Json = Record<string, any>;
  const networks = new Map<string, Json>(),
    volumes = new Map<string, Json>(),
    containers = new Map<string, Json>();
  let networkSequence = 0,
    containerSequence = 0;
  const deletes: string[] = [];
  const originalImage = "sha256:" + "a".repeat(64);
  const savedImages = new Map<string, Json>();
  let captured = 0;
  const imageDetail = {
    Id: originalImage,
    RepoDigests: [artifactRef],
    Architecture: "amd64",
    Os: "linux",
    Config: { Cmd: ["/bin/sh"] },
    RootFS: { Layers: ["base"] },
    Size: 100,
  };
  const runningReads = new Map<string, number>();
  const fetcher = vi.fn(
    async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input)),
        path = url.pathname.split("/docker/")[1] ?? "",
        method = init?.method ?? "GET";
      const json = (value: unknown) => Response.json(value);
      const parts = path.split("/"),
        id = decodeURIComponent(parts[1] ?? "");
      const container = containers.get(id),
        network =
          networks.get(id) ?? [...networks.values()].find((n) => n.Name === id);
      if (url.pathname === "/api/system/version")
        return json({ ServerVersion: "2.45.2" });
      if (path === "info")
        return json({
          ID: "hitchlet-simulator",
          Architecture: "amd64",
          ServerVersion: "29.0.0",
        });
      if (
        faults.checkoutIntegration &&
        method === "POST" &&
        path === "commit"
      ) {
        const source = containers.get(url.searchParams.get("container")!);
        if (!source || source.State.Running)
          throw Error("capture requires stopped original workload");
        const sourceImage = savedImages.get(source.Image) ?? imageDetail;
        expect(JSON.parse(String(init!.body))).toEqual(sourceImage.Config);
        const tag =
          url.searchParams.get("repo") + ":" + url.searchParams.get("tag");
        const imageId = "sha256:" + (++captured).toString(16).padStart(64, "0");
        const stored = {
          ...sourceImage,
          Id: imageId,
          RepoTags: [tag],
          Config: {
            Labels: {
              "io.hitchlet.checkout-capture": url.searchParams
                .get("changes")!
                .split("=")[1],
            },
          },
          RootFS: {
            Layers: [...sourceImage.RootFS.Layers, "captured-" + captured],
          },
          Size: sourceImage.Size + 5,
        };
        savedImages.set(tag, stored);
        savedImages.set(imageId, stored);
        return json({ Id: imageId });
      }
      if (method === "DELETE") {
        deletes.push(path);
        if (path.startsWith("containers/")) containers.delete(id);
        else if (path.startsWith("volumes/")) volumes.delete(id);
        else if (path.startsWith("networks/"))
          networks.delete(network?.Id ?? id);
        else throw new Error("Unexpected synthetic delete");
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && path === "networks/create") {
        const body = JSON.parse(String(init!.body)),
          sequence = ++networkSequence;
        const n = {
          ...body,
          Id: "a".repeat(63) + String(sequence),
          Options: {
            ...(!faults.ignoreIngress && body.Options),
            "com.docker.network.bridge.name": "br-fixture" + sequence,
          },
          IPAM: {
            Config: [
              {
                Subnet: `172.30.${sequence}.0/24`,
                Gateway: `172.30.${sequence}.1`,
              },
            ],
          },
        };
        if (faults.networkDriver) n.Driver = faults.networkDriver;
        networks.set(n.Id, n);
        return json({ Id: n.Id });
      }
      if (method === "POST" && path === "volumes/create") {
        const v = JSON.parse(String(init!.body));
        volumes.set(v.Name, { ...v, Options: v.DriverOpts });
        return json({ Name: v.Name });
      }
      if (
        method === "POST" &&
        path === "containers/create" &&
        faults.containerFailure === "create"
      )
        return new Response("PRIVATE_RUNTIME_TEXT", { status: 500 });
      if (
        method === "POST" &&
        path.endsWith("/start") &&
        faults.containerFailure === "start"
      )
        return new Response("PRIVATE_RUNTIME_TEXT", { status: 500 });
      if (method === "POST" && path === "containers/create") {
        const body = JSON.parse(String(init!.body));
        if (
          body.Labels["io.hitchlet.member"] === "gateway" &&
          faults.gatewayCapabilities
        )
          body.HostConfig.CapAdd = [...faults.gatewayCapabilities];
        if (body.Labels["io.hitchlet.member"] === "gateway") {
          if (faults.gatewayMissingTun) body.HostConfig.Devices = [];
          if (faults.gatewayForwardingDisabled)
            body.HostConfig.Sysctls["net.ipv4.ip_forward"] = "0";
        }
        const image =
          gateway && body.Image === gateway.artifactRef
            ? "synthetic-gateway-image"
            : faults.checkoutIntegration
              ? body.Image
              : "synthetic-image";
        const c = {
          Id:
            faults.toolSession || faults.checkoutIntegration
              ? String(++containerSequence).padStart(64, "0")
              : "synthetic-container-" + ++containerSequence,
          Name: "/" + url.searchParams.get("name"),
          Image: image,
          Config: {
            ...body,
            ...(faults.entrypointHealth
              ? { Healthcheck: { Test: faults.entrypointHealth.test } }
              : {}),
          },
          HostConfig: body.HostConfig,
          State: { Running: false, Status: "created" },
          NetworkSettings: {
            Ports: Object.fromEntries(
              Object.keys(body.ExposedPorts).map((p) => [
                p,
                body.HostConfig.PortBindings[p],
              ]),
            ),
            Networks: Object.fromEntries(
              Object.entries(body.NetworkingConfig.EndpointsConfig).map(
                ([name, endpoint]) => {
                  const n = [...networks.values()].find(
                    (x) => x.Name === name,
                  )!;
                  return [
                    name,
                    {
                      ...(endpoint as Json),
                      NetworkID: faults.createdEmptyNetworkId ? "" : n.Id,
                      IPAddress: "",
                    },
                  ];
                },
              ),
            ),
          },
          Mounts: body.HostConfig.Mounts.map((m: Json) => ({
            Type: m.Type,
            Source: m.Source,
            Name: m.Type === "volume" ? m.Source : undefined,
            Destination: m.Target,
            RW: !m.ReadOnly,
            Propagation: m.BindOptions?.Propagation ?? "rprivate",
          })),
        };
        const ownedNetwork = [...networks.values()].find(
          (n) => n.Name === body.HostConfig.NetworkMode,
        )!;
        if (faults.networkModeAsId) c.HostConfig.NetworkMode = ownedNetwork.Id;
        if (faults.wrongNetworkMode)
          c.HostConfig.NetworkMode = "foreign-network";
        for (const endpoint of Object.values(
          c.NetworkSettings.Networks,
        ) as Json[]) {
          if (faults.createdMissingNetworkId) delete endpoint.NetworkID;
          if (faults.createdForeignNetworkId)
            endpoint.NetworkID = "foreign-network";
        }
        if (faults.createdWrongNetworkKey) {
          const endpoint = Object.values(c.NetworkSettings.Networks)[0];
          c.NetworkSettings.Networks = { "foreign-config-name": endpoint };
        }
        if (faults.extraAttachment)
          c.NetworkSettings.Networks.foreign = {
            NetworkID: "foreign-network",
            IPAddress: "198.51.100.2",
          };
        if (faults.publishedHostPort)
          c.HostConfig.PortBindings = {
            "3000/tcp": [{ HostIp: "0.0.0.0", HostPort: "3000" }],
          };
        containers.set(c.Id, c);
        if (
          body.Labels["io.hitchlet.member"] === "gateway" &&
          faults.loseGatewayCreateResponse
        ) {
          faults.loseGatewayCreateResponse = false;
          throw new Error(
            "Synthetic lost create response after Engine committed gateway",
          );
        }
        return json({ Id: c.Id });
      }
      if (method === "POST" && path.endsWith("/start")) {
        container!.State = {
          Running: starts,
          Status: starts ? "running" : "exited",
        };
        for (const [name, endpoint] of Object.entries(
          container!.NetworkSettings.Networks,
        ) as [string, Json][]) {
          const network = [...networks.values()].find(
            (n) => n.Name === name || n.Id === name,
          )!;
          endpoint.NetworkID = network.Id;
          endpoint.IPAddress =
            endpoint.IPAMConfig?.IPv4Address ??
            network.IPAM.Config[0].Subnet.replace(".0/24", ".2");
          if (faults.startedNetworkId)
            endpoint.NetworkID =
              faults.startedNetworkId === "empty" ? "" : "foreign-network";
          if (faults.startedOutsideAddress) endpoint.IPAddress = "192.0.2.77";
        }
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && path.endsWith("/stop")) {
        container!.State = {
          Running: false,
          Status: "exited",
          Pid: 0,
          Restarting: false,
          FinishedAt: "2026-12-31T00:00:00.000Z",
        };
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/archive"))
        return method === "GET"
          ? new Response(hostKeyArchive())
          : new Response(null, { status: 200 });
      if (path === "containers/json")
        return json(
          [...containers.values()].map((c) => ({
            Id: c.Id,
            Names: [c.Name],
            Labels: c.Config.Labels,
          })),
        );
      if (path === "networks") return json([...networks.values()]);
      if (path === "volumes") return json({ Volumes: [...volumes.values()] });
      if (path.startsWith("networks/"))
        return network
          ? json({
              ...network,
              Containers: Object.fromEntries(
                [...containers.values()]
                  .filter(
                    (c) =>
                      c.State.Running &&
                      (c.HostConfig.NetworkMode === network.Name ||
                        c.HostConfig.NetworkMode === network.Id),
                  )
                  .map((c) => [
                    c.Id,
                    {
                      Name: c.Name.slice(1),
                      IPv4Address: Object.values(
                        c.NetworkSettings.Networks as Json,
                      )[0].IPAddress,
                    },
                  ]),
              ),
            })
          : new Response(null, { status: 404 });
      if (path.startsWith("volumes/"))
        return volumes.has(id)
          ? json(volumes.get(id))
          : new Response(null, { status: 404 });
      if (path.endsWith("/json") && path.startsWith("containers/")) {
        if (
          container?.State.Running &&
          faults.processExit &&
          (container.Config.Labels["io.hitchlet.member"] ?? "workload") ===
            (faults.processExitMember ?? "workload")
        ) {
          const reads = (runningReads.get(id) ?? 0) + 1;
          runningReads.set(id, reads);
          if (faults.processExit === "start" || reads > 1)
            container.State = {
              Running: false,
              Status: "exited",
              ExitCode: 1,
              OOMKilled: false,
              Error: "PRIVATE_PROCESS_TEXT",
            };
        }
        if (!container) return new Response(null, { status: 404 });
        return json(
          container.State.Running && faults.entrypointHealth
            ? {
                ...container,
                State: {
                  ...container.State,
                  Health: { Status: faults.entrypointHealth.status },
                },
              }
            : container,
        );
      }
      const isGateway =
        gateway && decodeURIComponent(path).includes(gateway.digest);
      const wanted = isGateway ? gateway! : { artifactRef, digest };
      if (
        path.startsWith("distribution/") &&
        isGateway &&
        faults.rejectGatewayImage
      )
        return new Response(null, { status: 503 });
      if (path.startsWith("distribution/") && faults.manifestFailure)
        return new Response(faults.manifestFailure.body, {
          status: faults.manifestFailure.status,
        });
      if (path.startsWith("distribution/"))
        return json({
          Descriptor: {
            digest: wanted.digest,
            mediaType: "application/vnd.docker.distribution.manifest.v2+json",
          },
          Platforms: [{ architecture: "amd64", os: "linux" }],
        });
      if (faults.checkoutIntegration && path.startsWith("images/")) {
        const detail = savedImages.get(id);
        if (detail) return json(detail);
        if (id === originalImage || id === artifactRef || id === digest)
          return json(imageDetail);
        return new Response(null, { status: 404 });
      }
      if (path.startsWith("images/"))
        return json({
          Id: isGateway ? "synthetic-gateway-image" : "synthetic-image",
          RepoDigests: [wanted.artifactRef],
          Architecture: "amd64",
          Os: "linux",
          ...(faults.toolSession
            ? { Config: { Entrypoint: ["node"], Cmd: ["/app/worker.mjs"] } }
            : {}),
        });
      throw new Error(`Unexpected synthetic Docker request ${method} ${path}`);
    },
  );
  return {
    fetcher,
    deletes,
    containers,
    networks,
    volumes,
    get captured() {
      return captured;
    },
  };
}

async function fixture(
  referenceCount: number,
  accessMode: "ssh" | "vnc" | "none" = "ssh",
  starts = true,
  networkEgress: readonly NetworkDestination[] = [],
  containerGroup?: ContainerGroup,
  faults: {
    loseGatewayCreateResponse: boolean;
    rejectGatewayImage?: boolean;
    gatewayCapabilities?: string[];
    skipProvision?: boolean;
    skipReserve?: boolean;
    provisioningTimeoutSeconds?: number;
    projectEndpoint?: ProjectEndpoint;
    dockerBridge?: boolean;
    bridgeIngress?: () => Promise<string | undefined>;
    ignoreIngress?: boolean;
    createdEmptyNetworkId?: boolean;
    createdMissingNetworkId?: boolean;
    createdForeignNetworkId?: boolean;
    networkModeAsId?: boolean;
    wrongNetworkMode?: boolean;
    createdWrongNetworkKey?: boolean;
    startedNetworkId?: "empty" | "foreign";
    startedOutsideAddress?: boolean;
    extraAttachment?: boolean;
    publishedHostPort?: boolean;
    networkDriver?: string;
    manifestFailure?: { status: number; body: string };
    containerFailure?: "create" | "start";
    processExit?: "start" | "readiness";
    processExitMember?: "workload" | "gateway";
    entrypointHealth?: { test: string[]; status: string };
    toolSession?: ToolSession;
    toolStartupReady?: (allocationId: string) => boolean;
    toolStorageInterrupted?: () => boolean;
    auditMounts?: (
      mounts: RuntimeStorageResult["mounts"],
    ) => RuntimeStorageResult["mounts"];
    releaseTools?: () => void | Promise<void>;
    cleanupLane?: AbortSignal;
    checkoutIntegration?: boolean;
    gatewayMissingTun?: boolean;
    gatewayForwardingDisabled?: boolean;
  } = { loseGatewayCreateResponse: false },
) {
  vi.clearAllMocks();
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "hitchlet-proof-provider-")),
  );
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [resolve("dist/cli/init-simulator.js")],
    { env: { ...process.env, DATA_DIR: dir } },
  );
  const consumerId = stdout.match(/Consumer ID: (\S+)/)![1]!,
    versionId = stdout.match(/Image version: (\S+)/)![1]!,
    seedNetworkId = stdout.match(/Network profile: (\S+)/)![1]!,
    adminId = stdout.match(/Initial admin ID: (\S+)/)![1]!;
  const storage = await openStorage(dir);
  cleanup.push(() => storage.close());
  const serviceAdminId = await fixtureServiceConsumer(storage, adminId);
  const installation = (await storage.get<{ installation_id: string }>(
    "SELECT installation_id FROM installations WHERE singleton=1",
  ))!;
  let now = Date.now();
  const clock = () => now;
  const losesResponse = faults.loseGatewayCreateResponse;
  const networkProfile =
    networkEgress.length || faults.dockerBridge
      ? await new SQLiteProfileStore(storage, clock).createProfile("network", {
          name: "synthetic explicit host endpoints",
          config: {
            ...(faults.dockerBridge ? { dockerMode: "bridge" } : {}),
            allowedEgress: networkEgress,
            allowedIngressSourceCidrs: [],
            ipv6: "disabled",
          },
          authorizedConsumerIds: [consumerId],
        })
      : null;
  const networkId = networkProfile?.id ?? seedNetworkId;
  const profile = await new SQLiteProfileStore(storage, clock).createProfile(
    "storage",
    {
      name: "synthetic dynamic source",
      protocol: "local",
      secretVersionRef: null,
      config: {
        sourceRef: "/approved",
        allowedSubpaths: ["mounts"],
        allowedModes: ["read_write", "read_only"],
      },
      authorizedConsumerIds: [consumerId],
    },
  );
  const digest = "sha256:" + "a".repeat(64),
    artifactRef = "docker.io/example/node@" + digest;
  await storage.run(
    "UPDATE nodes SET config_json=json_object('executionMode','docker'),capabilities_json=json_set(capabilities_json,'$.verifiedStorageProfileRevisionIds',json(?))",
    [JSON.stringify([profile.revisionId])],
  );
  // Synthetic node qualification for this newly created fixture revision only.
  {
    const node = (await storage.get<{ id: string; version: bigint }>(
      "SELECT id,version FROM nodes",
    ))!;
    const adminId = (await storage.get<{ id: string }>(
      "SELECT id FROM consumers WHERE role='admin'",
    ))!.id;
    const evidence = {
      transport: "ssh" as const,
      engineId: "hitchlet-simulator",
      dockerVersion: "29.0.0",

      architecture: "amd64",
      os: "linux",
      cpuCount: 8,
      memoryBytes: 16 * 1024 ** 3,
      containerCount: 0,
      unmanagedContainerCount: 0,
      storageRoot: "/var/lib/docker",
      apiVersion: "1.54",
      minimumApiVersion: "1.44",
    };
    await storage.run(
      "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) SELECT ?,connection_id,revision+1,'ssh://docker.fixture:22','1',?,json_object('transport','ssh'),verified_runtime_identity_id,?, ?,? FROM provider_connection_revisions",
      [
        randomUUID(),
        "secret:" + "a".repeat(32),
        now,
        JSON.stringify(evidence),
        now,
      ],
    );
    await storage.run(
      "UPDATE provider_connections SET current_revision_id=(SELECT id FROM provider_connection_revisions ORDER BY revision DESC LIMIT 1)",
    );
    await storage.run(
      "UPDATE nodes SET admission='disabled',config_json=json_set(config_json,'$.runtimeProfile',json(?))",
      [
        JSON.stringify(
          faults.toolSession ? { toolSession: faults.toolSession } : {},
        ),
      ],
    );
    const admin = createInventoryAdmin(storage, {
      now: clock,
      readSecret: async () => "synthetic-only",
      dockerFactsForRevision: async () => evidence,
    });
    await admin.configureEngineStorage(
      node.id,
      { kind: "local", path: evidence.storageRoot, expectedRevisionId: null },
      adminId,
      randomUUID(),
    );
    await admin.attestNodeCapabilities({
      nodeId: node.id,
      expectedVersion: Number(node.version),
      engineId: evidence.engineId,
      dockerVersion: evidence.dockerVersion,
      architecture: "amd64",
      checkedAt: new Date(now).toISOString(),
      networkProfileRevisionIds: [
        networkProfile?.revisionId ??
          (await storage.get<{ id: string }>(
            "SELECT id FROM network_profile_revisions WHERE profile_id=?",
            [networkId],
          ))!.id,
      ],
      storageProfileRevisionIds: [profile.revisionId],
      operatorId: adminId,
      requestId: randomUUID(),
      report: {
        runId: randomUUID(),
        sha256: "a".repeat(64),
        scopes: Object.fromEntries(
          (faults.dockerBridge
            ? ["resourceLimits"]
            : [
                "resourceLimits",
                "firewallInput",
                "firewallForward",
                "ipv6",
                accessMode === "vnc" ? "vncBootstrap" : "sshBootstrap",
                "cleanupRecovery",
              ]
          ).map((name) => [
            name,
            {
              status: "passed" as const,
              summary: `synthetic ${name}`,
              evidenceRef: `fixture:${name}`,
            },
          ]),
        ),
        storageScopes: {
          readOnly: "passed",
          independentWrite: "passed",
          sourceBoundary: "passed",
          persistentSurvival: "passed",
        },
      },
    });
    await storage.run("UPDATE nodes SET observed_at_ms=?", [now - 46000]);
    expect(await admin.refreshDockerObservations()).toMatchObject({
      checked: 1,
      refreshed: 1,
      unhealthy: 0,
    });
    expect((await admin.listNodes())[0]!.capabilities).toMatchObject({
      verified: true,
      supportedAccess: faults.dockerBridge
        ? []
        : [accessMode === "vnc" ? "vnc" : "ssh"],
    });
    const capability = JSON.parse(
      (await storage.get<{ capabilities_json: string }>(
        "SELECT capabilities_json FROM nodes",
      ))!.capabilities_json,
    );
    expect(capability.networkPolicyEnforcement).toBe(
      faults.dockerBridge ? "unsupported" : "verified",
    );
    expect(capability.verifiedNetworkProfileRevisionIds).toHaveLength(
      faults.dockerBridge ? 0 : 1,
    );
    expect(Object.keys(capability.manualReport.scopes)).toHaveLength(
      faults.dockerBridge ? 1 : 6,
    );
  }
  await storage.run(
    "UPDATE system_maintenance SET runtime_disks_json=json_object((SELECT id FROM nodes),json(?)) WHERE singleton=1",
    [
      JSON.stringify({
        state: "healthy",
        observedAtMs: now,
        availableMiB: 100000,
        reserveMiB: 128,
      }),
    ],
  );
  await storage.run(
    "UPDATE image_artifacts SET artifact_ref=?,content_digest=?,requirements_json=?,access_recipe_json=?",
    [
      artifactRef,
      digest,
      JSON.stringify({
        bootstrap: {
          mechanism: containerGroup
            ? "hitchlet-container-group-entrypoint-v1"
            : accessMode === "none"
              ? "hitchlet-container-entrypoint-v1"
              : accessMode === "vnc"
                ? "hitchlet-node-vnc-v1"
                : "hitchlet-node-ssh-v1",
          contractVersion: "1",
          identityReset: true,
        },
        ...(containerGroup === undefined ? {} : { containerGroup }),
      }),
      JSON.stringify({
        accessProtocols: accessMode === "none" ? [] : [accessMode],
        ports: accessMode === "none" ? [] : [accessMode === "vnc" ? 5900 : 22],
        account: "workspace",
        allowedSourceCidrs: [],
        discovery: accessMode === "none" ? "none" : "docker-published-port",
        readiness:
          accessMode === "none"
            ? "container-running"
            : accessMode === "vnc"
              ? "rfb-password-authenticated"
              : "ssh-public-key-authenticated-fingerprint",
      }),
    ],
  );
  const revision = {
    kind: "local",
    path: faults.checkoutIntegration
      ? join(dir, "checkout-engine")
      : "/var/lib/docker",
    backingId: "b".repeat(64),
    revisionId: randomUUID(),
  } as const;
  const imageStoreRevision = {
    kind: revision.kind,
    path: revision.path,
    revisionId: revision.revisionId,
  };
  await storage.run("UPDATE runtime_identities SET engine_storage_json=?", [
    JSON.stringify(faults.checkoutIntegration ? revision : imageStoreRevision),
  ]);
  const transport = dockerTransport(
    artifactRef,
    digest,
    starts,
    containerGroup?.gateway,
    faults,
  );
  const logto = await fixtureLogto(join(dir, "logto.json"), transport.fetcher);
  await logto.writeMachines({
    consumer: { consumerId, scopes: roleScopes("consumer") },
    operator: { consumerId: serviceAdminId, scopes: roleScopes("admin") },
  });
  const networkResult = vi.fn(
    async (command: RuntimeNetworkCommand): Promise<RuntimeNetworkResult> => {
      if (faults.dockerBridge)
        throw new Error(
          "Ordinary bridge must never call Runtime network actions",
        );
      return {
        commandId: command.commandId,
        operationId: command.operationId,
        allocationId: command.allocationId,
        generation: command.generation,
        nativeEngineId: "hitchlet-simulator",
        status:
          command.kind === "network.ensure"
            ? "installed"
            : command.kind === "network.revoke"
              ? "revoked"
              : command.kind === "network.remove"
                ? "removed"
                : "present",
        rulesetHash:
          command.kind === "network.remove"
            ? null
            : command.kind === "network.revoke"
              ? hashRuntimeNetworkRules(command.plan, true)
              : command.plan.expectedRulesetHash,
        verifiedAt: new Date(now).toISOString(),
      };
    },
  );
  const getOrCreate = vi.fn(async () => ({
    privateKey: "synthetic-private",
    publicKey: "synthetic-public",
    fingerprint: "synthetic-fingerprint",
    secretRef: "synthetic-secret",
  }));
  const toolPackAction = vi.fn(async (input: RuntimeToolPackAction) => {
    const action = runtimeToolPackActionSchema.parse(input);
    if (action.kind === RuntimeToolPackKind.Prepare)
      return runtimeToolPackResultSchema.parse({
        ...action,
        rootSource: `/var/lib/tools/allocations/${action.allocationId}-${action.generation}`,
      });
    if (action.kind === RuntimeToolPackKind.Ready) {
      const workload = transport.containers.get(action.containerId);
      expect(workload?.Config.Entrypoint).toEqual([runtimeToolCli]);
      expect(workload?.Mounts).toContainEqual(
        expect.objectContaining({ Destination: runtimeToolRoot, RW: false }),
      );
      return runtimeToolPackResultSchema.parse({
        ...action,
        ready:
          workload?.State.Running === true &&
          (faults.toolStartupReady?.(action.allocationId) ?? true),
      });
    }
    if (action.kind === RuntimeToolPackKind.Release) {
      await faults.releaseTools?.();
      expect(
        [...transport.containers.values()].some(
          (container) =>
            container.Config.Labels["io.hitchlet.allocation"] ===
            action.allocationId,
        ),
      ).toBe(false);
      return runtimeToolPackResultSchema.parse(action);
    }
    throw new Error("Unexpected Runtime tool action");
  });
  const keyFile = join(dir, "vnc-fixture.key");
  let vncSecrets: LocalSecretStore | undefined;
  if (accessMode === "vnc") {
    await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
    vncSecrets = await LocalSecretStore.open(dir, keyFile);
  }
  const vncMaterials = vncSecrets
    ? new SQLiteAccessMaterialStore(storage, vncSecrets, clock)
    : undefined;
  const probeVnc = vi.fn(
    async (_host: string, _port: number, password: string) => {
      expect(password).toMatch(/^[A-Za-z0-9_-]{8}$/);
    },
  );
  const checkoutReturn = faults.checkoutIntegration
    ? new CheckoutReturnCoordinator(storage)
    : undefined;
  const composition =
    checkoutReturn && createDockerCheckoutComposition(storage, checkoutReturn);
  const workspacesByRuntime = new Map<string, DockerCheckoutWorkspaces>();
  const socketTransport = {
    send: ({
      path,
      method,
      headers,
      body,
    }: Parameters<
      import("@hitchlet/provider-docker").DockerEngineTransport["send"]
    >[0]) =>
      fetch("http://docker.fixture/docker/" + path, {
        method,
        ...(headers ? { headers } : {}),
        ...(body === undefined ? {} : { body: body as BodyInit }),
      }),
  };
  const checkoutWorkspace = async (
    request: RuntimeDockerCheckoutRequest,
  ): Promise<RuntimeDockerCheckoutResult> => {
    let native = workspacesByRuntime.get(request.runtimeIdentityId);
    if (!native) {
      expect(request.storage.path).toBe(revision.path);
      const root = join(
        revision.path,
        ".hitchlet-checkout-" + request.runtimeIdentityId,
      );
      await mkdir(root, { recursive: true, mode: 0o700 });
      await mkdir(join(root, "blank"), { mode: 0o555 });
      native = new DockerCheckoutWorkspaces(
        root,
        async (_f, input) => {
          if (
            [...transport.containers.values()].some(
              (c) =>
                c.State.Running &&
                c.Mounts.some(
                  (m: { Name?: string }) => m.Name === input.volumeName,
                ),
            )
          )
            throw Error("workspace still mounted");
        },
        async (_f, input) => {
          if (transport.volumes.has(input.volumeName))
            throw Error("volume still exists");
        },
      );
      workspacesByRuntime.set(request.runtimeIdentityId, native);
    }
    const {
      requestId,
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      storage: location,
      action,
      fence,
      input,
    } = request;
    const result = {
      requestId,
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      storage: location,
    };
    if (action === "checkout.prepare")
      return {
        ...result,
        action,
        branch: await native.prepareWorkspace(fence, input),
      };
    if (action === "checkout.inspect") {
      const branch = await native.inspectWorkspace(fence, input);
      return { ...result, action, ...(branch && { branch }) };
    }
    if (action === "checkout.protect")
      return {
        ...result,
        action,
        ...(await native.protectWorkspace(
          fence,
          input,
          request.target,
          request.stopPointId,
        )),
      };
    await native.settleWorkspace(fence, input, request.transfer);
    return { ...result, action, settled: true };
  };
  const checkoutBinding = async (plan: ProvisionPlan) => {
    if (!composition || !plan.resolved.checkout) return {};
    const identity = plan.identity;
    return bindDockerCheckoutRuntime(
      composition,
      plan,
      {
        revisionId: identity.connectionRevisionId,
        endpointRef: "fixture",
        providerEndpointId: "fixture",
        nativeEngineId: "hitchlet-simulator",
        recoveredGuest: false,
        runtimeProfile: {},
        providerEvidence: { dockerVersion: "29.0.0" },
      },
      { transport: socketTransport, runtimeNetwork: { checkoutWorkspace } },
      execution,
    );
  };
  const execution: DockerEngineProvider = new DockerEngineProvider(
    async (plan) => ({
      ...(await checkoutBinding(plan)),
      transport: {
        send: ({ path, method, headers, body }) =>
          fetch("http://docker.fixture/docker/" + path, {
            method,
            ...(headers ? { headers } : {}),
            ...(body === undefined ? {} : { body: body as BodyInit }),
          }),
      },
      engineId: "hitchlet-simulator",
      providerEvidence: { dockerVersion: "29.0.0" },
      toolPackAction,
      agentId: "synthetic-agent",
      controllerEpoch: 1,
      networkCidrBase: "172.30.0.0/16",
      ingressSourceCidrs: [],
      effectiveDenyRevisionId: "synthetic-deny",
      accessHost: "192.0.2.1",
      userlandProxy: false,
      managementDenyRules: [],
      runtimeNetwork: {
        ensure: networkResult,
        inspect: networkResult,
        revoke: networkResult,
        remove: networkResult,
      },
      ...(faults.checkoutIntegration
        ? {
            engineWorkspace: async (request) => {
              const identity = {
                requestId: request.requestId,
                installationId: request.installationId,
                runtimeIdentityId: request.runtimeIdentityId,
                nativeEngineId: request.nativeEngineId,
              };
              if (request.action === "probe")
                return {
                  ...identity,
                  action: request.action,
                  location: revision,
                  availableMiB: 64000,
                };
              throw new Error(
                "Unexpected legacy Engine workspace action in a Checkout fixture",
              );
            },
          }
        : {}),
      storageFacts: async (request) => {
        if (request.mounts.length && faults.toolStorageInterrupted?.())
          throw new RuntimeAgentTransportError(true);
        const mounts = request.mounts.map((m) => ({
          grantId: m.grantId,
          resolvedSourceRef: resolve(m.approvedSourceRef, m.authorizedSubpath),
          sourceValidationEvidenceId: "synthetic:" + m.grantId,
        }));
        return {
          requestId: request.requestId,
          installationId: request.installationId,
          runtimeIdentityId: request.runtimeIdentityId,
          nativeEngineId: request.nativeEngineId,
          observedAtMs: now,
          controllerEpoch: 1,
          inventory: null,
          imageStore: { root: "/var/lib/docker", availableMiB: 100000 },
          mounts: mounts.length
            ? (faults.auditMounts?.(mounts) ?? mounts)
            : mounts,
        };
      },
    }),
    {
      getOrCreate,
      ...(vncMaterials
        ? {
            getOrCreateVnc: vncMaterials.getOrCreateVnc.bind(vncMaterials),
            retireVnc: vncMaterials.retireVnc.bind(vncMaterials),
          }
        : {}),
    },
    clock,
    probeSsh,
    undefined,
    probeVnc,
    checkoutReturn && {
      async captureStoppedCheckout(capture) {
        const plan = await checkoutReturn.resolveCaptureAllocation(
          capture.fence,
        );
        const assigned = await checkoutBinding(plan);
        if (!("checkoutRuntime" in assigned))
          throw Error("missing checkout runtime");
        const proof =
          await assigned.checkoutRuntime!.captureStoppedCheckout(capture);
        await assigned.recordCapture!(proof);
        return proof;
      },
      async prepareCold() {
        throw Error("requires exact allocation binding");
      },
      async inspectWorkspace() {
        throw Error("requires exact allocation binding");
      },
    },
  );
  checkoutReturn?.bindProviders({ docker: execution });
  if (faults.checkoutIntegration) {
    // The synthetic Docker transport just attests the original immutable image; record its actual fixture cache observation.
    await storage.run(
      "INSERT OR REPLACE INTO image_caches(node_id,image_artifact_id,desired_state,observed_state,local_ref,digest_verified_at_ms) SELECT n.id,a.id,'present','ready',a.content_digest,? FROM nodes n CROSS JOIN image_artifacts a WHERE a.image_version_id=?",
      [clock(), versionId],
    );
    const registration = (await storage.get<{
      id: string;
      runtime_identity_id: string;
      connection_revision_id: string;
      installation_id: string;
    }>(
      "SELECT n.id,n.runtime_identity_id,c.current_revision_id AS connection_revision_id,(SELECT installation_id FROM installations WHERE singleton=1) AS installation_id FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id",
    ))!;
    await storage.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.checkoutProviderRegistration',json(?)) WHERE id=?",
      [
        JSON.stringify({
          registrationId: randomUUID(),
          engineId: registration.id,
          runtimeIdentityId: registration.runtime_identity_id,
          connectionRevisionId: registration.connection_revision_id,
          identityAuthorityId: registration.installation_id,
          capabilities: [
            {
              capabilityId: randomUUID(),
              evidenceId: randomUUID(),
              verifiedAtMs: clock(),
              kind: "container",
              architecture: "amd64",
              guestOs: "linux",
              accelerators: [],
              network: {
                isolation: "trusted",
                enforcePolicy: true,
                managedProject: false,
              },
              storage: { workspaceSlotCount: 2, saveAtStopPoint: true },
              executionCheckpoint: "none",
            },
          ],
        }),
        registration.id,
      ],
    );
  }
  const tickets = createTicketService({
    storage,
    installationId: installation.installation_id,
    now: clock,
    enabledExecutionMode: "docker",
  });
  const worker = createOperationWorker({
    ...((faults.bridgeIngress || faults.projectEndpoint) && {
      networkAttachments: {
        ...(faults.bridgeIngress && { bridgeIngress: faults.bridgeIngress }),
        ...(faults.projectEndpoint && {
          endpoint: async () => faults.projectEndpoint,
        }),
        attach: async () => {},
        detach: async () => {},
        reconcile: async () => {},
      },
    }),
    storage,
    ...(faults.cleanupLane && { cleanupLane: faults.cleanupLane }),
    ...(checkoutReturn && { storageReturn: checkoutReturn }),
    execution,
    installationId: installation.installation_id,
    now: clock,
    enabledExecutionMode: "docker",
  });
  const receipt = faults.checkoutIntegration
    ? await tickets.acquire(consumerId, "synthetic-acquire", {
        image: { versionId },
        resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 128 },
        networkProfileId: networkId,
        access: { protocol: "none" },
        checkout: {
          mode: "new",
          workspaces: [{ name: "Code" }, { name: "Result" }],
        },
      })
    : await tickets.acquire(consumerId, "synthetic-acquire", {
        image: { versionId },
        resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        networkProfileId: networkId,
        lease: {
          requestedSeconds: 900,
          maximumLifetimeSeconds: 3600,
          ...(faults.provisioningTimeoutSeconds !== undefined && {
            provisioningTimeoutSeconds: faults.provisioningTimeoutSeconds,
          }),
        },
        ...(accessMode === "none"
          ? { access: { protocol: "none" as const } }
          : {}),
        ...(accessMode === "ssh" ? {} : { access: { protocol: accessMode } }),
        storage: Array.from({ length: referenceCount }, (_, n) => ({
          storageProfileId: profile.id,
          authorizedSubpath:
            "mounts/borrow/" +
            (n === 0 ? "project" : n === 1 ? "home" : "gateway-config"),
          mountPath:
            n === 0 ? "/work" : n === 1 ? "/persist/home" : "/persist/gateway",
          mode: n === 2 ? "read_only" : "read_write",
        })),
      });
  if (!faults.skipReserve) await tickets.reserveNext();
  if (!faults.skipProvision && !faults.skipReserve) await worker.reconcile();
  const queries = createTicketQueries(storage, clock),
    ready = await queries.get(consumerId, receipt.ticketId);
  if (
    starts &&
    !losesResponse &&
    !faults.rejectGatewayImage &&
    !faults.projectEndpoint &&
    faults.gatewayCapabilities === undefined &&
    !faults.extraAttachment &&
    !faults.manifestFailure &&
    !faults.containerFailure &&
    !faults.processExit &&
    !faults.publishedHostPort &&
    !faults.networkDriver &&
    !faults.createdEmptyNetworkId &&
    !faults.createdMissingNetworkId &&
    !faults.createdForeignNetworkId &&
    !faults.wrongNetworkMode &&
    !faults.createdWrongNetworkKey &&
    !faults.startedNetworkId &&
    !faults.startedOutsideAddress &&
    !faults.gatewayMissingTun &&
    !faults.gatewayForwardingDisabled &&
    !faults.skipProvision &&
    !faults.skipReserve
  )
    expect(
      ready?.phase,
      JSON.stringify({
        ready,
        operations: await storage.all(
          "SELECT kind,state,result_json FROM operations",
        ),
      }),
    ).toBe("ready");
  if (ready!.lease) expect(ready!.lease!.claimedAt).toBeNull();
  return {
    dir,
    logtoFile: logto.configFile,
    consumerToken: await logto.token("consumer"),
    adminToken: await logto.token("operator"),
    storage,
    clock,
    advance: (ms: number) => {
      now += ms;
    },
    tickets,
    worker,
    queries,
    ready: ready!,
    consumerId,
    transport,
    getOrCreate,
    vncSecrets,
    probeVnc,
    networkResult,
    networkId,
    networkProfile,
    toolPackAction,
    revision,
    versionId,
  };
}

it("fences profile rows by the live Lease and keeps its last committed samples for history", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const lease = f.ready.lease!;
  await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
    f.clock(),
    lease.id,
  ]);
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  const target = await new SQLiteToolActivationStore(f.storage).readTarget({
    ticketId: f.ready.id,
    consumerId: f.consumerId,
    leaseId: lease.id,
    generation: lease.generation,
  });
  const settings = { enabled: true, intervalSeconds: 2, retentionDays: 7 };
  await expect(
    monitoring.view(f.ready.id, f.consumerId),
  ).resolves.toMatchObject({
    available: true,
    enabled: false,
    intervalSeconds: 5,
  });
  await expect(monitoring.view(f.ready.id, randomUUID())).rejects.toMatchObject(
    { code: "not_found" },
  );
  await monitoring.configure(
    f.ready.id,
    f.consumerId,
    lease.id,
    target,
    settings,
    f.clock(),
  );
  const first = (await monitoring.dueProfiles(lease.id))[0]!;
  const openedAt = f.clock();
  f.advance(3_000);
  const skew = 7_500;
  const streamId = randomUUID();
  const one = {
    streamId,
    sequence: 0,
    sample: { observedAtMs: openedAt + 1_000, memoryBytes: 650_000_000 },
  };
  const two = {
    ...one,
    sequence: 1,
    sample: { ...one.sample, observedAtMs: openedAt + 2_000 },
  };
  const childOom = { kind: "oom" as const, observedAtMs: openedAt + 1_500 };
  const exitOom = {
    kind: "oom" as const,
    observedAtMs: openedAt + 2_500,
    exitCode: 137,
  };
  const nodeTime = (sample: { observedAtMs: number }) =>
    sample.observedAtMs + skew;
  const batch = {
    state: "running" as const,
    samples: [one, two].map((frame) => ({
      ...frame,
      sample: { ...frame.sample, observedAtMs: nodeTime(frame.sample) },
    })),
    ooms: [
      { observedAtMs: nodeTime(childOom) },
      { observedAtMs: nodeTime(exitOom), exitCode: exitOom.exitCode },
    ],
    runtimeNowMs: f.clock() + skew,
    eventsReadThroughMs: f.clock() + skew,
    cursor: { streamId, sequence: 1 },
  };
  await monitoring.recordResult(first, batch, f.clock());
  await monitoring.recordResult(first, batch, f.clock());
  const committed = (await monitoring.dueProfiles(lease.id))[0]!;
  expect(committed).toMatchObject({
    cursorStream: streamId,
    cursorSequence: 1,
    cursorClockOffset: -skew,
    eventsReadThroughMs: f.clock() + skew,
  });
  await monitoring.configure(
    f.ready.id,
    f.consumerId,
    lease.id,
    target,
    { enabled: false, intervalSeconds: 1, retentionDays: 1 },
    f.clock(),
  );
  await monitoring.recordResult(
    first,
    { ...batch, samples: [{ ...two, sequence: 2 }] },
    f.clock(),
  );
  await expect(monitoring.view(f.ready.id, undefined)).resolves.toMatchObject({
    enabled: false,
    state: "stopping",
    intervalSeconds: 2,
    retentionDays: 7,
  });
  expect((await monitoring.dueProfiles(lease.id))[0]?.cursorSequence).toBe(1);
  await monitoring.configure(
    f.ready.id,
    f.consumerId,
    lease.id,
    target,
    settings,
    f.clock(),
  );
  expect((await monitoring.dueProfiles())[0]?.sessionId).toBe(first.sessionId);
  await monitoring.recordResult(
    first,
    { state: "off", samples: [] },
    f.clock(),
  );
  const reopened = (await monitoring.dueProfiles())[0]!;
  expect(reopened.sessionId).not.toBe(first.sessionId);
  expect(reopened.eventsReadThroughMs).toBeNull();
  await monitoring.recordResult(
    first,
    { state: "off", samples: [] },
    f.clock(),
  );
  await expect(
    monitoring.view(f.ready.id, f.consumerId),
  ).resolves.toMatchObject({ enabled: true });
  await expect(
    monitoring.history(
      f.ready.id,
      f.consumerId,
      openedAt - 1000,
      f.clock() + 1000,
    ),
  ).resolves.toEqual({ samples: [one, two], events: [childOom, exitOom] });
  const oldSample = {
    ...one,
    sequence: 4,
    sample: { ...one.sample, observedAtMs: f.clock() - 6 * 86_400_000 },
  };
  await f.storage.run(
    `INSERT INTO lease_profile_samples(lease_id,stream_id,sequence,observed_at_ms,sample_json)
     VALUES (?,?,?,?,?)`,
    [
      lease.id,
      oldSample.streamId,
      oldSample.sequence,
      oldSample.sample.observedAtMs,
      JSON.stringify(oldSample.sample),
    ],
  );
  await expect(
    monitoring.history(
      f.ready.id,
      f.consumerId,
      f.clock() - 7 * 86_400_000,
      f.clock() + 1000,
    ),
  ).resolves.toEqual({
    samples: [oldSample, one, two],
    events: [childOom, exitOom],
  });
  await monitoring.prune(f.clock() + 8 * 86_400_000);
  await expect(
    monitoring.history(
      f.ready.id,
      f.consumerId,
      openedAt - 1000,
      f.clock() + 1000,
    ),
  ).resolves.toEqual({ samples: [], events: [] });
});

it("preserves backlog intervals through forward and backward Runtime clock changes and rejects pruned OOM replays", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const lease = f.ready.lease!;
  const opened = f.clock();
  await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
    opened,
    lease.id,
  ]);
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  const target = await monitoring.profileTarget(f.ready.id, f.consumerId);
  await monitoring.configure(
    f.ready.id,
    f.consumerId,
    lease.id,
    target,
    {
      enabled: true,
      intervalSeconds: 1,
      retentionDays: 1,
    },
    opened,
  );
  const streamId = randomUUID();
  const oom = { observedAtMs: opened + 500 };
  const frame = (sequence: number, timestamp: number) => ({
    streamId,
    sequence,
    sample: { observedAtMs: timestamp, cpuUsageMicros: sequence * 500_000 },
  });

  let [row] = await monitoring.dueProfiles(lease.id);
  await monitoring.recordResult(
    row!,
    {
      state: "running",
      runtimeNowMs: opened + 1_000,
      samples: [frame(0, opened + 1_000)],
      ooms: [oom],
    },
    opened + 1_000,
  );
  [row] = await monitoring.dueProfiles(lease.id);
  await monitoring.recordResult(
    row!,
    {
      state: "running",
      runtimeNowMs: opened + 11_000,
      sampleClockMs: opened + 4_000,
      samples: [
        frame(1, opened + 2_000),
        frame(2, opened + 3_000),
        frame(3, opened + 4_000),
      ],
    },
    opened + 4_000,
  );
  [row] = await monitoring.dueProfiles(lease.id);
  expect(row).toMatchObject({ cursorSequence: 3, cursorClockOffset: 0 });
  await monitoring.recordResult(
    row!,
    {
      state: "stopping",
      runtimeNowMs: opened + 3_000,
      sampleClockMs: opened + 6_000,
      samples: [frame(4, opened + 5_000), frame(5, opened + 6_000)],
    },
    opened + 6_000,
  );
  [row] = await monitoring.dueProfiles(lease.id);
  expect(row).toMatchObject({
    cursorSequence: 5,
    cursorClockOffset: 0,
    state: "stopping",
    enabled: true,
  });
  const history = await monitoring.history(
    f.ready.id,
    f.consumerId,
    opened,
    opened + 6_000,
  );
  expect(
    history.samples.map(({ sample }) => sample.observedAtMs - opened),
  ).toEqual([1_000, 2_000, 3_000, 4_000, 5_000, 6_000]);
  expect(history.events).toEqual([{ kind: "oom", ...oom }]);
  const nextDay = opened + 86_400_000 + 1_000;
  await monitoring.prune(nextDay);
  expect(
    await f.storage.get(
      "SELECT count(*) AS remaining FROM lease_profile_retired_events",
    ),
  ).toEqual({ remaining: 1n });
  await monitoring.recordResult(
    row!,
    { state: "off", runtimeNowMs: nextDay - 7_000, samples: [], ooms: [oom] },
    nextDay,
  );
  expect(
    await f.storage.get(
      "SELECT count(*) AS remaining FROM lease_profile_events",
    ),
  ).toEqual({ remaining: 0n });
  expect(await monitoring.dueProfiles(lease.id)).toEqual([]);
});

it.each([true, false])(
  "settles telemetry independently from verified return (Runtime reachable=%s)",
  async (reachable) => {
    const f = await fixture(0, "none", true, [], undefined, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      toolSession: { required: [] },
    });
    const lease = f.ready.lease!;
    await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
      f.clock(),
      lease.id,
    ]);
    const monitoring = new SQLiteLeaseMonitoring(f.storage);
    const target = await monitoring.profileTarget(f.ready.id, f.consumerId);
    await monitoring.configure(
      f.ready.id,
      f.consumerId,
      lease.id,
      target,
      {
        enabled: true,
        intervalSeconds: 1,
        retentionDays: 7,
      },
      f.clock(),
    );
    const [initial] = await monitoring.dueProfiles(lease.id);
    await monitoring.recordResult(
      initial!,
      { state: "running", samples: [] },
      f.clock(),
    );
    f.advance(1_500);
    const stoppedAt = f.clock();
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: lease.generation,
    });
    const [releasing] = await monitoring.dueProfiles(lease.id);
    expect(releasing?.stopAtMs).toBe(stoppedAt);
    const offline = { state: "stopping" as const, samples: [] };
    await monitoring.recordResult(releasing!, offline, f.clock(), true);
    await expect(
      monitoring.view(f.ready.id, f.consumerId),
    ).resolves.toMatchObject({
      enabled: false,
      state: "stopping",
    });
    expect(await monitoring.dueProfiles(lease.id)).toHaveLength(1);

    await f.worker.reconcileCleanupLane();
    expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe(
      "released",
    );
    const [returned] = await monitoring.dueProfiles(lease.id);
    if (reachable) {
      await monitoring.recordResult(returned!, offline, f.clock(), true);
      expect(await monitoring.dueProfiles(lease.id)).toHaveLength(1);
      f.advance(1_000);
      const streamId = randomUUID();
      const admitted = {
        streamId,
        sequence: 0,
        sample: { observedAtMs: stoppedAt - 500, memoryBytes: 770_000_000 },
      };
      const tooLate = {
        ...admitted,
        sequence: 1,
        sample: { observedAtMs: stoppedAt + 500, memoryBytes: 780_000_000 },
      };
      // A response captured before return was applied only after cleanup had completed.
      await monitoring.recordResult(
        initial!,
        {
          state: "stopping",
          samples: [admitted, tooLate],
          sampleClockMs: f.clock(),
        },
        f.clock(),
      );
      const [draining] = await monitoring.dueProfiles(lease.id);
      expect(draining).toMatchObject({
        cursorStream: streamId,
        cursorSequence: 0,
        state: "stopping",
      });
      await monitoring.recordResult(
        draining!,
        { state: "off", samples: [] },
        f.clock(),
      );
      await expect(
        monitoring.history(
          f.ready.id,
          f.consumerId,
          stoppedAt - 1500,
          f.clock(),
        ),
      ).resolves.toEqual({ samples: [admitted], events: [] });
    } else {
      await monitoring.recordResult(returned!, offline, f.clock(), true);
      expect(await monitoring.dueProfiles(lease.id)).toHaveLength(1);
      f.advance(leaseProfileReplayWindowMs + 1);
      await monitoring.recordResult(returned!, offline, f.clock(), true);
    }
    await expect(
      monitoring.view(f.ready.id, f.consumerId),
    ).resolves.toMatchObject({
      enabled: false,
      state: "off",
    });
    expect(await monitoring.dueProfiles(lease.id)).toEqual([]);
  },
);

it("acknowledges pre-expiry samples with the shared v2 clock even before Ticket reconciliation", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const lease = f.ready.lease!;
  const cutoff = Date.now() - 500;
  const opened = cutoff - 5_000;
  await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
    opened,
    lease.id,
  ]);
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  await monitoring.configure(
    f.ready.id,
    f.consumerId,
    lease.id,
    await monitoring.profileTarget(f.ready.id, f.consumerId),
    { enabled: true, intervalSeconds: 1, retentionDays: 7 },
    opened,
  );
  await f.storage.run("UPDATE leases SET expires_at_ms=? WHERE id=?", [
    cutoff,
    lease.id,
  ]);
  const [expired] = await monitoring.dueProfiles(lease.id);
  expect(expired).toMatchObject({ live: false, stopAtMs: cutoff });
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe("ready");
  const streamId = randomUUID();
  const firmwareOffset = 4_000;
  const sample = {
    streamId,
    sequence: 0,
    sample: { observedAtMs: cutoff - 50 + firmwareOffset, memoryBytes: 42 },
  };
  const tooLate = {
    ...sample,
    sequence: 1,
    sample: { ...sample.sample, observedAtMs: cutoff + 50 + firmwareOffset },
  };
  const received = cutoff + 2_200;
  const receipt = {
    state: "stopping" as const,
    samples: [sample, tooLate],
    sampleClockMs: received - 800 + firmwareOffset,
    sampleCenterOffsetMs: -firmwareOffset,
  };
  await monitoring.recordResult(expired!, receipt, received);
  const [saved] = await monitoring.dueProfiles(lease.id);
  expect(saved).toMatchObject({
    cursorSequence: 0,
    cursorStream: streamId,
    state: "stopping",
  });
  await expect(
    monitoring.history(f.ready.id, f.consumerId, opened, received),
  ).resolves.toEqual({
    samples: [
      { ...sample, sample: { ...sample.sample, observedAtMs: cutoff - 50 } },
    ],
    events: [],
  });
});

it.each(["v2", "v3"])(
  "consumes expired %s backlog without persisting it or reviving it after retention grows",
  async (version) => {
    const f = await fixture(0, "none", true, [], undefined, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      toolSession: { required: [] },
    });
    const lease = f.ready.lease!;
    const ticket = f.ready.id;
    const owner = f.consumerId;
    const now = Date.now();
    const opened = now - 2 * 86_400_000;
    await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
      opened,
      lease.id,
    ]);
    const monitoring = new SQLiteLeaseMonitoring(f.storage);
    const target = await monitoring.profileTarget(ticket, owner);
    const settings = { enabled: true, intervalSeconds: 1, retentionDays: 1 };
    await monitoring.configure(
      ticket,
      owner,
      lease.id,
      target,
      settings,
      opened,
    );
    const streamId = randomUUID();
    const expired = {
      streamId,
      sequence: 0,
      sample: { observedAtMs: opened + 2000, memoryBytes: 42 },
    };
    const current = {
      streamId,
      sequence: 1,
      sample: { observedAtMs: now - 1000, memoryBytes: 43 },
    };
    const clock =
      version === "v3"
        ? { sampleCenterOffsetMs: 0, sampleClockUpperOffsetMs: 1 }
        : { sampleCenterOffsetMs: 0 };
    const due = async () => (await monitoring.dueProfiles(lease.id))[0]!;
    const receipt = { state: "running" as const, ...clock };
    await monitoring.recordResult(
      await due(),
      { ...receipt, samples: [expired] },
      now,
    );
    const physical = () =>
      f.storage.all(
        "SELECT sequence FROM lease_profile_samples WHERE lease_id=? ORDER BY sequence",
        [lease.id],
      );
    expect(await physical()).toEqual([]);
    expect(await due()).toMatchObject({
      cursorStream: streamId,
      cursorSequence: 0,
      lastSampleAtMs: null,
    });
    await monitoring.configure(
      ticket,
      owner,
      lease.id,
      target,
      { ...settings, retentionDays: 7 },
      now + 100,
    );
    await monitoring.recordResult(
      await due(),
      { ...receipt, samples: [expired, current] },
      now + 100,
    );
    expect(await physical()).toEqual([{ sequence: 1n }]);
    expect(await due()).toMatchObject({
      cursorSequence: 1,
      lastSampleAtMs: current.sample.observedAtMs,
    });
    expect(
      (await monitoring.history(ticket, owner, opened, now + 100)).samples,
    ).toEqual([current]);
  },
);

it("does not restore an OOM first seen after its retention period", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const lease = f.ready.lease!;
  const ticket = f.ready.id;
  const owner = f.consumerId;
  const now = Date.now();
  const opened = now - 2 * 86_400_000;
  await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
    opened,
    lease.id,
  ]);
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  const target = await monitoring.profileTarget(ticket, owner);
  const settings = { enabled: true, intervalSeconds: 1, retentionDays: 1 };
  await monitoring.configure(ticket, owner, lease.id, target, settings, opened);
  const old = { observedAtMs: opened + 5_000, nanoRemainder: 100 };
  const current = { observedAtMs: now - 1_000, nanoRemainder: 200 };
  const receipt = {
    state: "running" as const,
    samples: [],
    runtimeNowMs: now,
  };
  const physical = () =>
    f.storage.all(
      "SELECT runtime_at_ms AS at FROM lease_profile_events WHERE lease_id=? ORDER BY at",
      [lease.id],
    );
  const [original] = await monitoring.dueProfiles(lease.id);
  await monitoring.recordResult(original!, { ...receipt, ooms: [old] }, now);
  expect(await physical()).toEqual([]);
  await monitoring.configure(
    ticket,
    owner,
    lease.id,
    target,
    { ...settings, retentionDays: 7 },
    now,
  );
  const [expanded] = await monitoring.dueProfiles(lease.id);
  await monitoring.recordResult(
    expanded!,
    { ...receipt, ooms: [old, current] },
    now,
  );
  expect(await physical()).toEqual([{ at: BigInt(current.observedAtMs) }]);
  expect((await monitoring.history(ticket, owner, opened, now)).events).toEqual(
    [{ kind: "oom", observedAtMs: current.observedAtMs }],
  );
});

it("holds the sampling stream display clock across separate verified exchanges", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const lease = f.ready.lease!;
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  const owner = f.consumerId;
  const now = Date.now();
  await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
    now - 5000,
    lease.id,
  ]);
  await monitoring.configure(
    f.ready.id,
    owner,
    lease.id,
    await monitoring.profileTarget(f.ready.id, owner),
    { enabled: true, intervalSeconds: 1, retentionDays: 7 },
    now - 5000,
  );
  const streamId = randomUUID();
  const first = {
    streamId,
    sequence: 0,
    sample: { observedAtMs: now - 4000, cpuUsageMicros: 1_000_000 },
  };
  const second = {
    streamId,
    sequence: 1,
    sample: { observedAtMs: now - 3000, cpuUsageMicros: 2_000_000 },
  };
  const [starting] = await monitoring.dueProfiles(lease.id);
  await monitoring.recordResult(
    starting!,
    {
      state: "running",
      samples: [first],
      sampleCenterOffsetMs: 2000,
      sampleClockUpperOffsetMs: 4001,
    },
    now,
  );
  const [running] = await monitoring.dueProfiles(lease.id);
  await monitoring.recordResult(
    running!,
    {
      state: "running",
      samples: [second],
      sampleCenterOffsetMs: 0,
      sampleClockUpperOffsetMs: 1,
    },
    now,
  );
  const history = await monitoring.history(f.ready.id, owner, now - 6000, now);
  expect(history.samples.map((frame) => frame.sequence)).toEqual([0, 1]);
  expect(
    history.samples[1]!.sample.observedAtMs -
      history.samples[0]!.sample.observedAtMs,
  ).toBe(1000);
});

it("preserves the pending OOM session across close and reopen in one lease", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const lease = f.ready.lease!;
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  const owner = f.consumerId;
  const now = Date.now();
  await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
    now - 5000,
    lease.id,
  ]);
  const target = await monitoring.profileTarget(f.ready.id, owner);
  const settings = { enabled: true, intervalSeconds: 1, retentionDays: 7 };
  await monitoring.configure(
    f.ready.id,
    owner,
    lease.id,
    target,
    settings,
    now - 5000,
  );
  const [first] = await monitoring.dueProfiles(lease.id);
  await monitoring.configure(
    f.ready.id,
    owner,
    lease.id,
    undefined,
    { ...settings, enabled: false },
    now,
  );
  await expect(
    monitoring.configure(
      f.ready.id,
      owner,
      lease.id,
      target,
      { ...settings, intervalSeconds: 2 },
      now,
    ),
  ).resolves.toMatchObject({
    enabled: true,
    state: "stopping",
    intervalSeconds: 2,
  });
  const [pending] = await monitoring.dueProfiles(lease.id);
  expect(pending).toMatchObject({
    sessionId: first!.sessionId,
    enabled: false,
  });
  const event = {
    observedAtMs: now - 1000,
    sampleClockMs: now - 1000,
    exitCode: 137,
  };
  await monitoring.recordResult(
    pending!,
    {
      state: "off",
      samples: [],
      ooms: [event],
      sampleCenterOffsetMs: 0,
      sampleClockUpperOffsetMs: 1,
    },
    now,
  );
  const [newSession] = await monitoring.dueProfiles(lease.id);
  expect(newSession).toMatchObject({
    enabled: true,
    state: "starting",
    intervalSeconds: 2,
  });
  expect(newSession!.sessionId).not.toBe(first!.sessionId);
  await monitoring.recordResult(
    pending!,
    {
      state: "off",
      samples: [],
      ooms: [{ observedAtMs: now - 750 }],
      sampleCenterOffsetMs: 0,
      sampleClockUpperOffsetMs: 1,
    },
    now + 500,
  );
  expect((await monitoring.dueProfiles(lease.id))[0]).toMatchObject({
    sessionId: newSession!.sessionId,
    enabled: true,
    state: "starting",
  });
  await monitoring.recordResult(
    newSession!,
    {
      state: "running",
      samples: [],
      ooms: [event],
      sampleCenterOffsetMs: 3000,
      sampleClockUpperOffsetMs: 10000,
    },
    now + 5000,
  );
  await expect(
    monitoring.history(f.ready.id, owner, now - 5000, now + 5000),
  ).resolves.toMatchObject({
    events: [{ kind: "oom", observedAtMs: event.observedAtMs, exitCode: 137 }],
  });
});

it.each(["lease-expiry", "explicit-close"] as const)(
  "keeps OOM history inside the monitoring window across replay and %s",
  async (termination) => {
    const f = await fixture(0, "none", true, [], undefined, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      toolSession: { required: [] },
    });
    const lease = f.ready.lease!;
    const owner = f.consumerId;
    const opened = Date.now() - 10_000;
    await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
      opened,
      lease.id,
    ]);
    const monitoring = new SQLiteLeaseMonitoring(f.storage);
    const settings = { enabled: true, intervalSeconds: 1, retentionDays: 7 };
    await monitoring.configure(
      f.ready.id,
      owner,
      lease.id,
      await monitoring.profileTarget(f.ready.id, owner),
      settings,
      opened,
    );
    const preConsent = {
      observedAtMs: opened - 200,
      sampleClockMs: opened - 200,
      exitCode: 137,
    };
    const initial = (await monitoring.dueProfiles(lease.id))[0]!;
    const receipt = {
      state: "running" as const,
      samples: [],
      ooms: [preConsent],
      sampleCenterOffsetMs: 0,
      sampleClockUpperOffsetMs: 1,
    };
    await monitoring.recordResult(initial, receipt, opened);
    await monitoring.recordResult(
      initial,
      {
        ...receipt,
        sampleCenterOffsetMs: 2_000,
        sampleClockUpperOffsetMs: 4_001,
      },
      opened + 5_000,
    );
    const history = () =>
      monitoring.history(
        f.ready.id,
        owner,
        opened - 1_000,
        Date.now() + 10_000,
      );
    expect.soft((await history()).events).toEqual([]);

    let cutoff: number;
    if (termination === "explicit-close") {
      await monitoring.configure(
        f.ready.id,
        owner,
        lease.id,
        undefined,
        { ...settings, enabled: false },
        opened + 2_000,
      );
      cutoff = Number(
        (await f.storage.get<{ disabledAt: bigint }>(
          "SELECT disabled_at_ms AS disabledAt FROM lease_profiles WHERE lease_id=?",
          [lease.id],
        ))!.disabledAt,
      );
      await monitoring.configure(
        f.ready.id,
        owner,
        lease.id,
        undefined,
        { ...settings, enabled: false },
        cutoff + 2_000,
      );
    } else {
      cutoff = opened + 3_000;
      await f.storage.run("UPDATE leases SET expires_at_ms=? WHERE id=?", [
        cutoff,
        lease.id,
      ]);
    }
    const allowed = cutoff - 500;
    const ambiguous = cutoff - 1;
    const late = cutoff + 1_000;
    const events = [allowed, ambiguous, late].map((at) => ({
      observedAtMs: at,
      sampleClockMs: at,
      exitCode: 137,
    }));
    await monitoring.recordResult(
      (await monitoring.dueProfiles(lease.id))[0]!,
      {
        ...receipt,
        state: "off",
        sampleClockUpperOffsetMs: 2,
        ooms: [preConsent, ...events],
      },
      cutoff + 3_000,
    );
    const retained = [{ kind: "oom", observedAtMs: allowed, exitCode: 137 }];
    expect((await history()).events).toEqual(retained);

    if (termination === "explicit-close") {
      await monitoring.prune(cutoff + 4_000);
      await monitoring.configure(
        f.ready.id,
        owner,
        lease.id,
        await monitoring.profileTarget(f.ready.id, owner),
        settings,
        cutoff + 5_000,
      );
      const [reopened] = await monitoring.dueProfiles(lease.id);
      expect(reopened?.sessionId).not.toBe(initial.sessionId);
      await monitoring.recordResult(
        reopened!,
        {
          ...receipt,
          sampleCenterOffsetMs: 17_000,
          sampleClockUpperOffsetMs: 25_000,
        },
        cutoff + 25_000,
      );
      expect((await history()).events).toEqual(retained);
    }
  },
);

it("keeps precise same-millisecond OOMs distinct across millisecond-only and repeated receipts", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const lease = f.ready.lease!;
  const ticket = f.ready.id;
  const owner = f.consumerId;
  const now = Date.now();
  await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
    now - 5000,
    lease.id,
  ]);
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  await monitoring.configure(
    ticket,
    owner,
    lease.id,
    await monitoring.profileTarget(ticket, owner),
    { enabled: true, intervalSeconds: 1, retentionDays: 7 },
    now - 5000,
  );
  const [row] = await monitoring.dueProfiles(lease.id);
  const at = now - 1000;
  const millisecondOnly = { observedAtMs: at, exitCode: 137 };
  const first = { observedAtMs: at, sampleClockMs: at, nanoRemainder: 123 };
  const second = { ...first, nanoRemainder: 124, exitCode: 137 };
  const outside = { ...first, nanoRemainder: 125, sampleClockMs: now - 10_000 };
  const reading = {
    state: "running" as const,
    samples: [],
    sampleCenterOffsetMs: 0,
    sampleClockUpperOffsetMs: 1,
  };
  const history = () => monitoring.history(ticket, owner, now - 6000, now);
  await monitoring.recordResult(
    row!,
    { ...reading, ooms: [millisecondOnly] },
    now,
  );
  expect((await history()).events).toEqual([
    { kind: "oom", ...millisecondOnly },
  ]);
  await monitoring.recordResult(
    row!,
    { ...reading, ooms: [first, second, outside] },
    now,
  );
  await monitoring.recordResult(
    row!,
    {
      ...reading,
      ooms: [second, first, { ...outside, sampleClockMs: at }, millisecondOnly],
    },
    now,
  );
  expect((await history()).events).toEqual([
    { kind: "oom", observedAtMs: at },
    { kind: "oom", ...millisecondOnly },
  ]);
  await monitoring.prune(now + 8 * 86_400_000);
  await monitoring.recordResult(
    row!,
    { ...reading, ooms: [second, first, millisecondOnly] },
    now,
  );
  expect((await history()).events).toEqual([]);
});

it("persists only provably pre-cutoff samples and consumes late or uncertain frames", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const lease = f.ready.lease!;
  const cutoff = Date.now() - 500;
  const opened = cutoff - 5_000;
  await f.storage.run("UPDATE leases SET claimed_at_ms=? WHERE id=?", [
    opened,
    lease.id,
  ]);
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  await monitoring.configure(
    f.ready.id,
    f.consumerId,
    lease.id,
    await monitoring.profileTarget(f.ready.id, f.consumerId),
    { enabled: true, intervalSeconds: 1, retentionDays: 7 },
    opened,
  );
  const [originalPoll] = await monitoring.dueProfiles(lease.id);
  await f.storage.run("UPDATE leases SET expires_at_ms=? WHERE id=?", [
    cutoff,
    lease.id,
  ]);
  const streamId = randomUUID();
  const sample = (sequence: number, delta: number) => ({
    streamId,
    sequence,
    sample: { observedAtMs: cutoff + delta, memoryBytes: 42 },
  });
  const first = sample(0, -1_000);
  // First outbound transit was 400 ms. The third sample was actually captured
  // after expiry. Even a falsely early nominal projection cannot write it.
  const batch = [first, sample(1, -50), sample(2, 200)];
  await monitoring.recordResult(
    originalPoll!,
    {
      state: "running",
      samples: batch,
      sampleCenterOffsetMs: -400,
      sampleClockUpperOffsetMs: 100,
    },
    Date.now(),
  );
  const [saved] = await monitoring.dueProfiles(lease.id);
  expect(saved).toMatchObject({ cursorSequence: 2, cursorStream: streamId });
  await expect(
    monitoring.history(f.ready.id, f.consumerId, opened, Date.now()),
  ).resolves.toEqual({
    samples: [
      { ...first, sample: { ...first.sample, observedAtMs: cutoff - 1_400 } },
    ],
    events: [],
  });
});

it.each([
  [0, "ssh", false],
  [2, "ssh", false],
  [0, "none", false],
  [2, "none", false],
  [0, "none", true],
  [2, "none", true],
] as const)(
  "ordinary Provider -> real SQLite journal -> both proof readers (%i references, %s, bridge=%s)",
  async (referenceCount, accessMode, dockerBridge = false) => {
    const f = await fixture(referenceCount, accessMode, true, [], undefined, {
        loseGatewayCreateResponse: false,
        dockerBridge,
      }),
      ticketId = f.ready.id,
      query = {
        leaseId: f.ready.lease!.id,
        generation: f.ready.lease!.generation,
      };
    const rows = await f.storage.all<{ kind: string; ownership: string }>(
      "SELECT kind,ownership FROM managed_resources ORDER BY ownership,kind",
    );
    expect(rows.filter((r) => r.ownership === "reference")).toEqual(
      Array.from({ length: referenceCount }, () => ({
        kind: "volume",
        ownership: "reference",
      })),
    );
    const rejected: unknown[] = [];
    const before = await readyProofReader(f, (d) => rejected.push(d))
      .read(f.consumerId, ticketId, query)
      .then(
        (value) => ({ value }),
        (error) => ({ error: error.code, rejected }),
      );
    expect
      .soft(before)
      .toMatchObject({ value: { ticketId, completeness: "complete" } });
    if ("value" in before) expect(before.value!.objects).toHaveLength(3);
    const leases = createLeaseService(f.storage, f.clock);
    const mismatch = await f.tickets.preview(f.consumerId, {
      image: { versionId: f.ready.pinnedImageVersionId },
      resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
      networkProfileId: f.networkId,
      access: { protocol: accessMode === "none" ? "ssh" : "none" },
    });
    expect(mismatch.availability).toBe("unsupported");
    await leases.renew(f.consumerId, ticketId, "synthetic-claim", {
      generation: query.generation,
      expectedLeaseVersion: f.ready.lease!.version,
    });
    await leases.reconcilePending();
    expect(
      (await f.queries.get(f.consumerId, ticketId))!.lease!.claimedAt,
    ).not.toBeNull();
    if (accessMode === "none") {
      const createCall = f.transport.fetcher.mock.calls.find(([input]) =>
        new URL(String(input)).pathname.endsWith("/containers/create"),
      )!;
      const body = JSON.parse(String(createCall[1]!.body));
      expect(body.ExposedPorts).toEqual({});
      expect(body.HostConfig.PortBindings).toEqual({});
      expect(body.Entrypoint).toBeUndefined();
      expect(body.Cmd).toEqual([]);
      expect(body.User).toBe("1000:1000");
      if (referenceCount)
        expect(
          body.HostConfig.Mounts.map((m: { Target: string }) => m.Target),
        ).toEqual(["/work", "/persist/home", "/workspace"]);
      expect(f.getOrCreate).not.toHaveBeenCalled();
      expect(probeSsh).not.toHaveBeenCalled();
      expect(
        f.transport.fetcher.mock.calls.some(([input]) =>
          new URL(String(input)).pathname.endsWith("/archive"),
        ),
      ).toBe(false);
      expect(
        f.networkResult.mock.calls.every(
          ([command]) => command.plan.publishedPorts.length === 0,
        ),
      ).toBe(true);
      await expect(
        createLeaseAccess(
          f.storage,
          new SQLiteLeaseAccessReadStore(f.storage),
          f.clock,
        ).get(f.consumerId, ticketId, "synthetic-access", query.generation),
      ).rejects.toMatchObject({ code: "access_not_applicable" });
      const persisted = await f.storage.get<{
        actual_resources_json: string;
        access_secret_ref: string | null;
      }>(
        "SELECT actual_resources_json,access_secret_ref FROM allocations WHERE ticket_id=?",
        [ticketId],
      );
      expect(persisted!.access_secret_ref).toBeNull();
      expect(
        JSON.parse(persisted!.actual_resources_json).receipt.access,
      ).toBeUndefined();
    }
    await f.tickets.cancel(ticketId, f.consumerId, "consumer_release", {
      expectedGeneration: query.generation,
    });
    await f.worker.reconcileCleanupLane();
    expect((await f.queries.get(f.consumerId, ticketId))?.phase).toBe(
      "released",
    );
    const after = await cleanupProofReader(f)
      .read(f.consumerId, ticketId, query)
      .then(
        (value) => ({ value }),
        (error) => ({ error: error.code }),
      );
    expect
      .soft(after)
      .toMatchObject({ value: { ticketId, providerCleanup: "complete" } });
    if ("value" in after) expect(after.value!.receipts).toHaveLength(3);
    if (dockerBridge) expect(f.networkResult).not.toHaveBeenCalled();
    expect(f.transport.deletes).toHaveLength(3);
    expect(
      f.transport.deletes.every((path) => !path.includes("storage:")),
    ).toBe(true);
  },
);

it("does not mark an exited entrypoint ready and still reclaims its actual owned resources", async () => {
  const f = await fixture(2, "none", false);
  expect(f.ready.phase).not.toBe("ready");
  expect(f.getOrCreate).not.toHaveBeenCalled();
  expect(probeSsh).not.toHaveBeenCalled();
  await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
    expectedGeneration: f.ready.lease!.generation,
  });
  await f.worker.reconcileCleanupLane();
  expect((await f.queries.get(f.consumerId, f.ready.id))!.phase).toBe(
    "released",
  );
  expect(f.transport.deletes).toHaveLength(3);
  expect(
    await cleanupProofReader(f).read(f.consumerId, f.ready.id, {
      leaseId: f.ready.lease!.id,
      generation: f.ready.lease!.generation,
    }),
  ).toMatchObject({
    version: "1.1",
    outcome: "reclaimed",
    objects: expect.any(Array),
  });
});

const groupRecipe: ContainerGroup = {
  gateway: {
    artifactRef: "docker.io/example/gateway@sha256:" + "b".repeat(64),
    digest: "sha256:" + "b".repeat(64),
    resources: { cpuMillis: 100, memoryMiB: 128, scratchMiB: 0 },
    mountPaths: ["/persist/gateway"],
    stateMountPath: "/var/lib/gateway",
    networkCapability: "tun",
    ipv4Forwarding: true,
    environment: {
      GATEWAY_CONFIG_FILE: "/persist/gateway/gateway.json",
      GATEWAY_KEY_FILE: "/persist/gateway/setup-key",
    },
  },
  links: [
    { from: "gateway", to: "workload", protocol: "tcp", ports: [3000] },
    { from: "workload", to: "gateway", protocol: "tcp", ports: [18080] },
  ],
};
it("reports the workload member's verified CPU limit on a Docker group", async () => {
  const f = await fixture(3, "none", true, [], groupRecipe, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: [] },
  });
  const monitoring = new SQLiteLeaseMonitoring(f.storage);
  await expect(
    monitoring.view(f.ready.id, f.consumerId),
  ).resolves.toMatchObject({
    cpuLimitMillis: 400,
  });
});

it.each([false, true])(
  "delivers a two-member lease before claim and proves complete group cleanup without deleting persistent references (bridge=%s)",
  async (dockerBridge) => {
    const f = await fixture(3, "none", true, [], groupRecipe, {
      loseGatewayCreateResponse: false,
      dockerBridge,
    });
    const query = {
      leaseId: f.ready.lease!.id,
      generation: f.ready.lease!.generation,
    };
    const inventory = await readyProofReader(f).read(
      f.consumerId,
      f.ready.id,
      query,
    );
    expect(inventory!.objects).toHaveLength(5);
    expect(
      inventory!.objects.filter((o) => o.kind === "container"),
    ).toHaveLength(2);
    expect(f.ready.lease!.claimedAt).toBeNull();
    const native = [...f.transport.containers.values()];
    expect(
      native.map((c) => c.Config.Labels["io.hitchlet.member"]).sort(),
    ).toEqual(["gateway", "workload"]);
    expect(native.reduce((n, c) => n + c.HostConfig.CpuQuota, 0)).toBe(50000);
    expect(native.reduce((n, c) => n + c.HostConfig.Memory, 0)).toBe(
      512 * 1024 * 1024,
    );
    expect(
      native.every(
        (c) => !c.HostConfig.Privileged && c.HostConfig.NetworkMode !== "host",
      ),
    ).toBe(true);
    const gateway = native.find(
      (c) => c.Config.Labels["io.hitchlet.member"] === "gateway",
    )!;
    const workload = native.find(
      (c) => c.Config.Labels["io.hitchlet.member"] === "workload",
    )!;
    expect(gateway.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(gateway.HostConfig.CapAdd).toEqual(["NET_ADMIN", "NET_RAW"]);
    expect(workload.Config.User).toBe("1000:1000");
    expect(workload.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(workload.HostConfig.CapAdd).toEqual([
      "CHOWN",
      "DAC_OVERRIDE",
      "FOWNER",
      "SETGID",
      "SETUID",
      "SYS_CHROOT",
      "NET_BIND_SERVICE",
    ]);
    expect(workload.HostConfig.Devices).toBeUndefined();
    expect(gateway.HostConfig.Devices).toEqual([
      {
        PathOnHost: "/dev/net/tun",
        PathInContainer: "/dev/net/tun",
        CgroupPermissions: "rw",
      },
    ]);
    expect(
      gateway.Mounts.find(
        (m: { Destination: string }) => m.Destination === "/persist/gateway",
      ),
    ).toMatchObject({ Type: "bind", RW: false });
    expect(
      workload.Mounts.some(
        (m: { Destination: string }) => m.Destination === "/persist/gateway",
      ),
    ).toBe(false);
    expect(
      inventory!.containerGroup!.members.find((m) => m.name === "gateway"),
    ).toMatchObject({
      artifactDigest: groupRecipe.gateway.digest,
      stateVolume: { target: "/var/lib/gateway", ownership: "owned" },
    });
    if (dockerBridge) expect(f.networkResult).not.toHaveBeenCalled();
    else {
      const ensured = f.networkResult.mock.calls.find(
        ([c]) => c.kind === "network.ensure",
      )![0].plan;
      expect(ensured.containerIds).toHaveLength(2);
      expect(ensured.memberLinks).toMatchObject([
        { fromIpv4: "172.30.1.3", toIpv4: "172.30.1.2", ports: [3000] },
        { fromIpv4: "172.30.1.2", toIpv4: "172.30.1.3", ports: [18080] },
      ]);
    }
    expect(f.getOrCreate).not.toHaveBeenCalled();
    expect(probeSsh).not.toHaveBeenCalled();
    const leases = createLeaseService(f.storage, f.clock);
    await leases.renew(f.consumerId, f.ready.id, "group-auto-claim", {
      generation: query.generation,
      expectedLeaseVersion: f.ready.lease!.version,
    });
    await leases.reconcilePending();
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: query.generation,
    });
    await f.worker.reconcileCleanupLane();
    expect((await f.queries.get(f.consumerId, f.ready.id))!.phase).toBe(
      "released",
    );
    const proof = (await cleanupProofReader(f).read(
      f.consumerId,
      f.ready.id,
      query,
    ))!;
    expect(proof.receipts).toHaveLength(5);
    expect(
      proof.receipts.find((r) => r.kind === "network_policy")!.networkRules,
    ).toBe(dockerBridge ? "not_applicable" : "removed");
    if (dockerBridge) expect(f.networkResult).not.toHaveBeenCalled();
    expect(f.transport.deletes).toHaveLength(5);
    expect(f.transport.containers.size).toBe(0);
    expect(f.transport.networks.size).toBe(0);
  },
);

it("reclaims both group members when startup fails without claiming ready or waiting for business registration", async () => {
  const f = await fixture(3, "none", false, [], groupRecipe);
  expect(f.ready.phase).not.toBe("ready");
  await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
    expectedGeneration: f.ready.lease!.generation,
  });
  await f.worker.reconcileCleanupLane();
  expect((await f.queries.get(f.consumerId, f.ready.id))!.phase).toBe(
    "released",
  );
  expect(f.transport.deletes).toHaveLength(5);
});

it("freezes explicit host scope through Provider and cleanup despite a newer empty profile revision", async () => {
  const endpoints: NetworkDestination[] = [
    {
      cidr: "203.0.113.10/32",
      protocol: "tcp",
      ports: [8443],
      destinationScope: "host",
    },
    {
      cidr: "203.0.113.11/32",
      protocol: "tcp",
      ports: [22],
      destinationScope: "host",
    },
  ];
  const f = await fixture(2, "none", true, endpoints);
  const query = {
    leaseId: f.ready.lease!.id,
    generation: f.ready.lease!.generation,
  };
  expect(
    await readyProofReader(f).read(f.consumerId, f.ready.id, query),
  ).toMatchObject({ completeness: "complete" });
  const frozen = await f.storage.get<{ accepted_contract_json: string }>(
    "SELECT accepted_contract_json FROM tickets WHERE id=?",
    [f.ready.id],
  );
  const resolved = await f.storage.get<{
    contract_hash: string;
    network_binding_json: string;
  }>(
    "SELECT r.contract_hash,r.network_binding_json FROM resolved_provision_contracts r JOIN allocations a ON a.resolved_provision_contract_id=r.id WHERE a.ticket_id=?",
    [f.ready.id],
  );
  expect(
    JSON.parse(frozen!.accepted_contract_json).network.allowedEgress,
  ).toEqual(endpoints);
  expect(JSON.parse(resolved!.network_binding_json).allowedEgress).toEqual(
    endpoints,
  );
  const ensure = f.networkResult.mock.calls.find(
    ([c]) => c.kind === "network.ensure",
  )![0];
  expect(ensure.plan.egress).toEqual(endpoints);
  expect(
    hashRuntimeNetworkRules({
      ...ensure.plan,
      egress: endpoints.map(({ destinationScope: _, ...r }) => r),
    }),
  ).not.toBe(ensure.plan.expectedRulesetHash);
  const leases = createLeaseService(f.storage, f.clock);
  await leases.renew(f.consumerId, f.ready.id, "synthetic-host-claim", {
    generation: query.generation,
    expectedLeaseVersion: f.ready.lease!.version,
  });
  await leases.reconcilePending();
  await new SQLiteProfileStore(f.storage, f.clock).newProfileRevision(
    "network",
    f.networkId,
    f.networkProfile!.version,
    {
      config: {
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        ipv6: "disabled",
      },
    },
  );
  await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
    expectedGeneration: query.generation,
  });
  await f.worker.reconcileCleanupLane();
  expect(
    f.networkResult.mock.calls.every(
      ([c]) => JSON.stringify(c.plan.egress) === JSON.stringify(endpoints),
    ),
  ).toBe(true);
  expect(
    f.networkResult.mock.calls.some(([c]) => c.kind === "network.revoke"),
  ).toBe(true);
  expect(
    f.networkResult.mock.calls.some(([c]) => c.kind === "network.remove"),
  ).toBe(true);
  expect(
    await cleanupProofReader(f).read(f.consumerId, f.ready.id, query),
  ).toMatchObject({ providerCleanup: "complete" });
  expect(f.transport.deletes).toHaveLength(3);
});

it.each([
  [false, false, false],
  [true, false, false],
  [false, true, false],
  [true, true, false],
  [false, true, true],
  [true, true, true],
])(
  "registers, validates and publishes an entrypoint artifact through the ordinary image path (group=%s, bridge=%s, tools=%s)",
  async (group, dockerBridge, tools) => {
    const validationGroup = {
      ...groupRecipe,
      gateway: { ...groupRecipe.gateway, mountPaths: [] },
    };
    const toolSession = tools
      ? {
          required: ["node@24.22.3"],
          startupDigests: { "node@24.22.3": "sha256:" + "b".repeat(64) },
        }
      : undefined;
    const f = await fixture(
      0,
      "none",
      true,
      [],
      group ? validationGroup : undefined,
      {
        loseGatewayCreateResponse: false,
        dockerBridge,
        createdEmptyNetworkId: true,
        ...(toolSession ? { toolSession } : {}),
      },
    );
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: f.ready.lease!.generation,
    });
    await f.worker.reconcileCleanupLane();
    const adminId = (await f.storage.get<{ id: string }>(
      "SELECT id FROM consumers WHERE role='admin'",
    ))!.id;
    const nodeId = (await f.storage.get<{ id: string }>(
      "SELECT id FROM nodes",
    ))!.id;

    const admin = createInventoryAdmin(f.storage, {
      now: f.clock,
      dockerFactsForRevision: async () => {
        throw new Error("Unexpected external discovery");
      },
    });
    if (group) {
      const companion = await admin.createDraft({
        name: "synthetic gateway source",
        version: "1",
        architecture: "amd64",
        artifactRef: validationGroup.gateway.artifactRef,
        digest: validationGroup.gateway.digest,
        minimumResources: { cpuMillis: 100, memoryMiB: 128, scratchMiB: 0 },
        bootstrap: {
          mechanism: "hitchlet-container-entrypoint-v1",
          contractVersion: "1",
          identityReset: true,
        },
        access: {
          accessProtocols: [],
          ports: [],
          account: "workspace",
          allowedSourceCidrs: [],
          discovery: "none",
          readiness: "container-running",
        },
        authorizedConsumerIds: [adminId, f.consumerId],
      });
      Object.assign(validationGroup.gateway, {
        imageVersionId: companion.versionId,
        imageArtifactId: companion.artifactId,
      });
    }
    const draft = await admin.createDraft({
      name: "synthetic entrypoint publication",
      ...(group ? { containerGroup: validationGroup } : {}),
      version: "1",
      architecture: "amd64",
      artifactRef: "docker.io/example/node@sha256:" + "a".repeat(64),
      digest: "sha256:" + "a".repeat(64),
      minimumResources: { cpuMillis: 100, memoryMiB: 128, scratchMiB: 0 },
      bootstrap: {
        mechanism: group
          ? "hitchlet-container-group-entrypoint-v1"
          : "hitchlet-container-entrypoint-v1",
        contractVersion: "1",
        identityReset: true,
      },
      access: {
        accessProtocols: [],
        ports: [],
        account: "workspace",
        allowedSourceCidrs: [],
        discovery: "none",
        readiness: "container-running",
      },
      authorizedConsumerIds: [adminId, f.consumerId],
    });
    const validationRequest: Parameters<AdminService["scheduleValidation"]>[0] =
      {
        versionId: draft.versionId,
        requestedBy: adminId,
        imageArtifactId: draft.artifactId,
        nodeId,
        networkProfileId: f.networkId,
        storage: [],
        deadlineSeconds: 120,
        resources: {
          request: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
          limit: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
          isolation: "shared_kernel",
          scratchEnforcement: "best_effort",
          accelerators: [],
        },
      };
    if (dockerBridge && !group) {
      const original = (await f.storage.get<{ capabilities_json: string }>(
        "SELECT capabilities_json FROM nodes",
      ))!.capabilities_json;
      const filtered = await admin.createProfile("network", {
        name: "synthetic filtered revision",
        config: {
          allowedEgress: [],
          allowedIngressSourceCidrs: [],
          ipv6: "disabled",
        },
        authorizedConsumerIds: [adminId, f.consumerId],
      });
      for (const missing of [
        "cpuHardLimit",
        "memoryHardLimit",
        "capacity",
        "manualReport",
        "filtered",
      ] as const) {
        const caps = JSON.parse(original);
        if (missing !== "filtered") delete caps[missing];
        await f.storage.run("UPDATE nodes SET capabilities_json=?", [
          JSON.stringify(caps),
        ]);
        const networkProfileId =
          missing === "filtered" ? filtered.id : f.networkId;
        const blocked = await admin.scheduleValidation({
          ...validationRequest,
          networkProfileId,
        });
        expect(blocked).toMatchObject({
          scheduler: "blocked",
          blockReason: "node_capacity_or_network_capability_unverified",
        });
        expect(
          await f.storage.get(
            "SELECT id FROM allocations WHERE image_validation_id=?",
            [blocked.validationId],
          ),
        ).toBeUndefined();
        await admin.cancelValidation(blocked.validationId);
        if (missing !== "capacity") {
          const preview = await f.tickets.preview(f.consumerId, {
            image: { versionId: f.ready.pinnedImageVersionId },
            networkProfileId,
            resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
            access: { protocol: "none" },
          });
          expect(preview.eligibleNodeIds, missing).toEqual([]);
          expect(preview.reasons).toContain(
            missing === "filtered"
              ? "network_profile_unverified"
              : "capabilities_unavailable",
          );
        }
      }
      await f.storage.run("UPDATE nodes SET capabilities_json=?", [original]);
    }
    if (dockerBridge)
      await f.storage.run(
        "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.expiresAt',?)",
        [new Date(f.clock() - 1).toISOString()],
      );
    const run = await admin.scheduleValidation(validationRequest);
    expect(run).toMatchObject({ scheduler: "queued" });
    await f.worker.reconcile();
    await f.worker.reconcileCleanupLane();
    expect(
      await f.storage.get(
        "SELECT state,test_outcome,cleanup_status FROM image_validations WHERE id=?",
        [run.validationId],
      ),
      JSON.stringify(
        await f.storage.all(
          "SELECT kind,state,result_json FROM operations WHERE allocation_id IN(SELECT id FROM allocations WHERE image_validation_id=?)",
          [run.validationId],
        ),
      ),
    ).toMatchObject({
      state: "succeeded",
      test_outcome: "passed",
      cleanup_status: "complete",
    });

    const entity = (await f.storage.get<{ entity_version: bigint }>(
      "SELECT entity_version FROM image_versions WHERE id=?",
      [draft.versionId],
    ))!;
    // The publication flow and store are real; the authenticated Engine probe is synthetic.
    expect(
      await new ImagePublicationService(
        new SQLiteImagePublicationStore(f.storage, f.clock),
        async () => true,
        f.clock,
      ).publish(draft.versionId, Number(entity.entity_version)),
    ).toMatchObject({ status: "published" });
    expect(f.getOrCreate).not.toHaveBeenCalled();
    expect(probeSsh).not.toHaveBeenCalled();
    if (dockerBridge) expect(f.networkResult).not.toHaveBeenCalled();
    if (toolSession) {
      const validated = await f.storage.get<{ id: string }>(
        "SELECT id FROM allocations WHERE image_validation_id=?",
        [run.validationId],
      );
      expect(f.toolPackAction).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: RuntimeToolPackKind.Prepare,
          allocationId: validated!.id,
          purpose: "validation",
          session: toolSession,
        }),
      );
      expect(f.toolPackAction).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: RuntimeToolPackKind.Release,
          allocationId: validated!.id,
        }),
      );
      const lease = await f.tickets.acquire(
        f.consumerId,
        "validated-tool-image",
        {
          image: { versionId: draft.versionId },
          networkProfileId: f.networkId,
          access: { protocol: "none" },
          resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        },
      );
      await f.tickets.reserveNext();
      await f.worker.reconcile();
      const delivered = (await f.queries.get(f.consumerId, lease.ticketId))!;
      expect(delivered.phase).toBe("ready");
      expect(f.toolPackAction).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: RuntimeToolPackKind.Prepare,
          allocationId: delivered.environmentId,
          session: toolSession,
        }),
      );
      expect(f.toolPackAction).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: RuntimeToolPackKind.Ready,
          allocationId: delivered.environmentId,
        }),
      );
      expect(
        [...f.transport.containers.values()].filter((container) =>
          container.Mounts.some(
            (mount: { Destination: string }) =>
              mount.Destination === runtimeToolRoot,
          ),
        ),
      ).toHaveLength(1);
      await f.tickets.cancel(lease.ticketId, f.consumerId, "consumer_release", {
        expectedGeneration: delivered.lease!.generation,
      });
      await f.worker.reconcileCleanupLane();
      expect(f.toolPackAction).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: RuntimeToolPackKind.Release,
          allocationId: delivered.environmentId,
        }),
      );
    }
  },
);

it.each([false, true])(
  "keeps another two-member lease running when one line returns (bridge=%s)",
  async (dockerBridge) => {
    const f = await fixture(3, "none", true, [], groupRecipe, {
      loseGatewayCreateResponse: false,
      dockerBridge,
    });
    const accepted = await f.storage.get<{ request_json: string }>(
      "SELECT request_json FROM tickets WHERE id=?",
      [f.ready.id],
    );
    const request = JSON.parse(accepted!.request_json);
    request.storage = request.storage.map((m: Record<string, unknown>) => ({
      ...m,
      authorizedSubpath: String(m.authorizedSubpath).replace(
        "borrow/",
        "borrow-b/",
      ),
    }));
    const second = await f.tickets.acquire(f.consumerId, "second-group-line", {
      image: { versionId: f.ready.pinnedImageVersionId },
      resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
      access: { protocol: "none" },
      networkProfileId: f.networkId,
      lease: { requestedSeconds: 900, maximumLifetimeSeconds: 3600 },
      storage: request.storage,
    });
    await f.tickets.reserveNext();
    await f.worker.reconcile();
    const b = (await f.queries.get(f.consumerId, second.ticketId))!;
    expect(b.phase).toBe("ready");
    const reader = readyProofReader(f);
    const aQuery = {
      leaseId: f.ready.lease!.id,
      generation: f.ready.lease!.generation,
    };
    const bQuery = { leaseId: b.lease!.id, generation: b.lease!.generation };
    const aInventory = (await reader.read(f.consumerId, f.ready.id, aQuery))!;
    const bInventory = (await reader.read(f.consumerId, b.id, bQuery))!;
    expect(
      aInventory.containerGroup!.members.every((a) =>
        bInventory.containerGroup!.members.every(
          (b) =>
            a.containerId !== b.containerId &&
            a.ipv4 !== b.ipv4 &&
            a.stateVolume.id !== b.stateVolume.id,
        ),
      ),
    ).toBe(true);
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: aQuery.generation,
    });
    await f.worker.reconcileCleanupLane();
    const aProof = (await cleanupProofReader(f).read(
      f.consumerId,
      f.ready.id,
      aQuery,
    ))!;
    expect(aProof.objects.map((o) => o.id).sort()).toEqual(
      aInventory.objects.map((o) => o.id).sort(),
    );
    expect(
      aProof.receipts.every((r) =>
        aInventory.objects.some((o) => o.id === r.resourceId),
      ),
    ).toBe(true);
    expect(await reader.read(f.consumerId, b.id, bQuery)).toMatchObject({
      completeness: "complete",
    });
    expect(f.transport.containers.size).toBe(2);
    expect(
      [...f.transport.containers.values()].every((c) => c.State.Running),
    ).toBe(true);
    expect(f.transport.networks.size).toBe(1);
    await f.tickets.cancel(b.id, f.consumerId, "consumer_release", {
      expectedGeneration: bQuery.generation,
    });
    await f.worker.reconcileCleanupLane();
    expect(
      (await cleanupProofReader(f).read(f.consumerId, b.id, bQuery))!.receipts,
    ).toHaveLength(5);
    if (dockerBridge) expect(f.networkResult).not.toHaveBeenCalled();
    expect(f.transport.deletes).toHaveLength(10);
    expect(f.transport.containers.size).toBe(0);
  },
);

it.each([false, true])(
  "recovers a committed gateway whose create response was lost without duplicating it (bridge=%s)",
  async (dockerBridge) => {
    const f = await fixture(3, "none", true, [], groupRecipe, {
      loseGatewayCreateResponse: true,
      dockerBridge,
      createdEmptyNetworkId: true,
    });
    expect(f.ready.phase).not.toBe("ready");
    expect(f.transport.containers.size).toBe(2);
    f.advance(10000);
    await f.worker.reconcile();
    const ready = (await f.queries.get(f.consumerId, f.ready.id))!;
    expect(
      ready.phase,
      JSON.stringify(
        await f.storage.all("SELECT state,result_json FROM operations"),
      ),
    ).toBe("ready");
    expect(
      f.transport.fetcher.mock.calls.filter(
        ([input, init]) =>
          new URL(String(input)).pathname.endsWith("/containers/create") &&
          JSON.parse(String(init!.body)).Labels["io.hitchlet.member"] ===
            "gateway",
      ),
    ).toHaveLength(1);
    const query = {
      leaseId: ready.lease!.id,
      generation: ready.lease!.generation,
    };
    expect(
      await readyProofReader(f).read(f.consumerId, ready.id, query),
    ).toMatchObject({ completeness: "complete" });
    await f.tickets.cancel(ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: query.generation,
    });
    await f.worker.reconcileCleanupLane();
    expect(
      (await cleanupProofReader(f).read(f.consumerId, ready.id, query))!
        .receipts,
    ).toHaveLength(5);
  },
);

it("rejects mutated member image, role and state facts from the actual persisted Provider inventory", async () => {
  const f = await fixture(3, "none", true, [], groupRecipe);
  const query = {
    leaseId: f.ready.lease!.id,
    generation: f.ready.lease!.generation,
  };
  const original = (await f.storage.get<{ actual_resources_json: string }>(
    "SELECT actual_resources_json FROM allocations WHERE ticket_id=?",
    [f.ready.id],
  ))!.actual_resources_json;
  const reader = readyProofReader(f);
  for (const change of [
    { artifactDigest: "sha256:" + "c".repeat(64) },
    { memberName: "workload" },
    { ipv4: "172.30.1.77" },
  ]) {
    const altered = JSON.parse(original);
    const object = altered.objects.find(
      (o: any) => o.kind === "container" && o.details?.memberName === "gateway",
    );
    Object.assign(object.details, change);
    await f.storage.run(
      "UPDATE allocations SET actual_resources_json=? WHERE ticket_id=?",
      [JSON.stringify(altered), f.ready.id],
    );
    await expect(
      reader.read(f.consumerId, f.ready.id, query),
    ).rejects.toMatchObject({ code: "conflict" });
  }
  await f.storage.run(
    "UPDATE allocations SET actual_resources_json=? WHERE ticket_id=?",
    [original, f.ready.id],
  );
  expect(await reader.read(f.consumerId, f.ready.id, query)).toMatchObject({
    completeness: "complete",
  });
  await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
    expectedGeneration: query.generation,
  });
  await f.worker.reconcileCleanupLane();
});

it.each([
  ["startup_failed", false],
  ["partial_create", false],
  ["reserved_never_started", false],
  ["queued_never_reserved", false],
  ["startup_failed", true],
  ["partial_create", true],
  ["reserved_never_started", true],
  ["queued_never_reserved", true],
] as const)(
  "pre-ready %s returns terminal cleanup evidence without fabricating ready (bridge=%s)",
  async (caseName, dockerBridge) => {
    const faults = {
      loseGatewayCreateResponse: false,
      dockerBridge,
      rejectGatewayImage: caseName === "partial_create",
      skipProvision: caseName === "reserved_never_started",
      skipReserve: caseName === "queued_never_reserved",
    };
    const f = await fixture(
      3,
      "none",
      caseName !== "startup_failed",
      [],
      groupRecipe,
      faults,
    );
    expect(f.ready.phase).not.toBe("ready");
    expect(
      await f.storage.get(
        "SELECT 1 FROM events WHERE aggregate_id=? AND event_type='ticket.ready'",
        [f.ready.id],
      ),
    ).toBeUndefined();
    const lease = f.ready.lease;
    if (lease)
      await expect(
        cleanupProofReader(f).read(f.consumerId, f.ready.id, {
          leaseId: lease.id,
          generation: lease.generation,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    await f.tickets.cancel(
      f.ready.id,
      f.consumerId,
      "consumer_cancel",
      lease ? { expectedGeneration: lease.generation } : undefined,
    );
    await f.worker.reconcileCleanupLane();
    if (dockerBridge) expect(f.networkResult).not.toHaveBeenCalled();
    const ticket = (await f.queries.get(f.consumerId, f.ready.id))!;
    expect(ticket.phase).toBe("released");
    const expectedObjects =
      caseName === "startup_failed" ? 5 : caseName === "partial_create" ? 4 : 0;
    expect(f.transport.deletes).toHaveLength(expectedObjects);
    expect(f.transport.containers.size).toBe(0);
    expect(f.transport.networks.size).toBe(0);
    if (!lease) {
      expect(ticket.cleanupStatus).toBe("not_needed");
      expect(
        await f.storage.get("SELECT id FROM allocations WHERE ticket_id=?", [
          ticket.id,
        ]),
      ).toBeUndefined();
      return;
    }
    const allocation = (await f.storage.get<any>(
      "SELECT manifest_id,manifest_complete,cleanup_status,observed_state,actual_resources_json FROM allocations WHERE ticket_id=?",
      [ticket.id],
    ))!;
    expect(allocation).toMatchObject({
      manifest_id: null,
      manifest_complete: 0n,
      cleanup_status: "complete",
      observed_state: "absent",
    });
    const cleanup = (await f.storage.get<any>(
      "SELECT state,result_json FROM operations WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.cleanup'",
      [ticket.id],
    ))!;
    expect(cleanup.state).toBe("succeeded");
    const evidence = JSON.parse(cleanup.result_json);
    if (caseName === "reserved_never_started")
      expect(evidence.noExternalCreate).toBe(true);
    else {
      expect(evidence.resources).toHaveLength(expectedObjects);
      expect(evidence.destructionReceipts).toHaveLength(expectedObjects);
      expect(evidence.inventory.completeness).toBe("complete");
      expect(
        evidence.destructionReceipts.every((r: any) => r.presence === "absent"),
      ).toBe(true);
    }
    expect(
      await f.storage.get(
        "SELECT 1 FROM capacity_claims WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND state<>'released'",
        [ticket.id],
      ),
    ).toBeUndefined();
    const query = { leaseId: lease.id, generation: lease.generation };
    const reader = cleanupProofReader(f);
    const proof = (await reader.read(f.consumerId, ticket.id, query))!;
    expect(proof).toMatchObject({
      version: "1.1",
      basis: "pre_ready_cleanup",
      outcome: expectedObjects ? "reclaimed" : "not_created",
      ticketId: ticket.id,
      leaseId: lease.id,
      generation: lease.generation,
      claimState: "released",
      leaseState: "revoked",
      providerCleanup: "complete",
    });
    expect(proof).not.toHaveProperty("manifest");
    expect(proof).not.toHaveProperty("containerGroup");
    expect(proof.objects).toHaveLength(expectedObjects);
    expect(proof.receipts).toHaveLength(expectedObjects);
    if (proof.version !== "1.1") throw new Error("Expected pre-ready proof");
    expect(proof.createJournal.effects).toHaveLength(expectedObjects);
    expect(proof.objects.some((o) => o.id.startsWith("storage:"))).toBe(false);
    expect(
      proof.objects
        .filter((o) => o.kind === "container")
        .map((o) => o.memberName)
        .sort(),
    ).toEqual(
      caseName === "startup_failed"
        ? ["gateway", "workload"]
        : caseName === "partial_create"
          ? ["workload"]
          : [],
    );

    if (expectedObjects)
      expect(proof.after).toMatchObject({
        presence: "absent",
        completeness: "complete",
      });
    else expect(proof.after).toBeNull();
    expect(
      await reader.read(f.consumerId, ticket.id, {
        ...query,
        expected: {
          manifestId: proof.cleanupManifest.id,
          manifestHash: proof.cleanupManifest.hash,
        },
      }),
    ).toEqual(proof);
    const app = await buildApp(
      loadConfig({
        DATA_DIR: f.dir,
        HITCHLET_LOGTO_FILE: f.logtoFile,
        LOG_LEVEL: "silent",
        EXECUTION_MODE: "docker",
        HITCHLET_SECRET_KEY_FILE: join(f.dir, "synthetic-unused.key"),
      }),
      { storage: f.storage },
    );
    try {
      const response = await app.inject({
        method: "GET",
        url: `/v1/tickets/${ticket.id}/cleanup-proof?${new URLSearchParams({ leaseId: lease.id, generation: String(lease.generation) })}`,
        headers: { authorization: `Bearer ${f.consumerToken}` },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        version: "1.1",
        cleanupManifest: proof.cleanupManifest,
        objects: proof.objects,
        receipts: proof.receipts,
      });
      // A new SDK instance represents original-ticket re-entry; no saved ready inventory is supplied.
      const sdk = new HitchletClient("https://controller.test", {
        auth: { kind: "bearer", token: f.consumerToken },
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const headers: Record<string, string> = {};
          new Headers(init?.headers).forEach((v, k) => {
            headers[k] = v;
          });
          const read = await app.inject({
            method: "GET",
            url: url.pathname + url.search,
            headers,
          });
          return new Response(read.body, {
            status: read.statusCode,
            headers: { "content-type": "application/json" },
          });
        },
      });
      expect(
        await sdk.ticketEvidence.cleanupProof(ticket.id, query),
      ).toMatchObject({
        version: "1.1",
        cleanupManifest: proof.cleanupManifest,
        objects: proof.objects,
        receipts: proof.receipts,
      });
    } finally {
      await app.close();
    }
    if (caseName === "startup_failed") {
      const provision = (await f.storage.get<any>(
        "SELECT id,result_json FROM operations WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.provision'",
        [ticket.id],
      ))!;
      for (const change of [
        "unknown_effect",
        "wrong_created_id",
        "missing_receipt",
        "wrong_runtime",
        "false_no_create",
        "wrong_network_rules",
      ] as const) {
        if (change === "unknown_effect" || change === "wrong_created_id") {
          const bad = JSON.parse(provision.result_json);
          if (change === "unknown_effect")
            bad.createEffects.container_gateway.state = "unknown";
          else
            bad.createEffects.container_gateway.resourceId =
              "foreign-container";
          await f.storage.run(
            "UPDATE operations SET result_json=? WHERE id=?",
            [JSON.stringify(bad), provision.id],
          );
        } else {
          const bad = JSON.parse(cleanup.result_json);
          if (change === "missing_receipt") bad.destructionReceipts.pop();
          else if (change === "wrong_runtime")
            bad.inventory.runtime.runtimeIdentityId = "foreign-runtime";
          else if (change === "wrong_network_rules")
            bad.destructionReceipts.find(
              (r: any) => r.kind === "network_policy",
            ).networkRules = dockerBridge ? "removed" : "not_applicable";
          else bad.noExternalCreate = true;
          await f.storage.run(
            "UPDATE operations SET result_json=? WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.cleanup'",
            [JSON.stringify(bad), ticket.id],
          );
        }
        await expect(
          reader.read(f.consumerId, ticket.id, query),
          change,
        ).rejects.toMatchObject({ code: "conflict" });
        await f.storage.run("UPDATE operations SET result_json=? WHERE id=?", [
          provision.result_json,
          provision.id,
        ]);
        await f.storage.run(
          "UPDATE operations SET result_json=? WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.cleanup'",
          [cleanup.result_json, ticket.id],
        );
      }
      expect(
        await reader.read("foreign-consumer", ticket.id, query),
      ).toBeNull();
      expect(
        await reader.read(f.consumerId, ticket.id, {
          ...query,
          generation: query.generation + 1,
        }),
      ).toBeNull();
      expect(await reader.read(f.consumerId, ticket.id, query)).toEqual(proof);
    }
  },
);

it.each([
  ["missing NET_RAW", ["NET_ADMIN"], false],
  ["extra SYS_ADMIN", ["NET_ADMIN", "NET_RAW", "SYS_ADMIN"], false],
  ["missing NET_RAW", ["NET_ADMIN"], true],
  ["extra SYS_ADMIN", ["NET_ADMIN", "NET_RAW", "SYS_ADMIN"], true],
] as const)(
  "rejects gateway capability readback with %s before starting either member (capabilities=%s, bridge=%s)",
  async (_name, capabilities, dockerBridge) => {
    const f = await fixture(3, "none", true, [], groupRecipe, {
      loseGatewayCreateResponse: false,
      gatewayCapabilities: [...capabilities],
      dockerBridge,
    });
    expect(f.ready.phase).not.toBe("ready");
    expect(f.transport.containers.size).toBe(2);
    expect(
      f.transport.fetcher.mock.calls.some(([input]) =>
        new URL(String(input)).pathname.endsWith("/start"),
      ),
    ).toBe(false);
    expect(
      f.networkResult.mock.calls.some(([c]) => c.kind === "network.ensure"),
    ).toBe(false);
    const query = {
      leaseId: f.ready.lease!.id,
      generation: f.ready.lease!.generation,
    };
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
      expectedGeneration: query.generation,
    });
    await f.worker.reconcileCleanupLane();
    const proof = await cleanupProofReader(f).read(
      f.consumerId,
      f.ready.id,
      query,
    );
    expect(proof).toMatchObject({
      version: "1.1",
      outcome: "reclaimed",
      providerCleanup: "complete",
    });
    expect(proof!.objects).toHaveLength(5);
    expect(proof!.receipts).toHaveLength(5);
    expect(f.transport.containers.size).toBe(0);
    expect(f.transport.deletes).toHaveLength(5);
  },
);

it("keeps the accepted native bridge mode through a newer filtered profile and rejects incompatible proof receipts", async () => {
  const f = await fixture(3, "none", true, [], groupRecipe, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
  });
  const query = {
    leaseId: f.ready.lease!.id,
    generation: f.ready.lease!.generation,
  };
  const frozen = (await f.storage.get<{ accepted_contract_json: string }>(
    "SELECT accepted_contract_json FROM tickets WHERE id=?",
    [f.ready.id],
  ))!;
  expect(JSON.parse(frozen.accepted_contract_json).network).toMatchObject({
    enforcement: "docker_bridge",
    verificationRequired: false,
  });
  await new SQLiteProfileStore(f.storage, f.clock).newProfileRevision(
    "network",
    f.networkId,
    f.networkProfile!.version,
    {
      config: {
        dockerMode: "filtered",
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        ipv6: "disabled",
      },
    },
  );
  await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
    expectedGeneration: query.generation,
  });
  await f.worker.reconcileCleanupLane();
  const reader = cleanupProofReader(f);
  const proof = (await reader.read(f.consumerId, f.ready.id, query))!;
  expect(
    proof.receipts.find((r) => r.kind === "network_policy")!.networkRules,
  ).toBe("not_applicable");
  expect(f.networkResult).not.toHaveBeenCalled();
  const op = (await f.storage.get<{ id: string; result_json: string }>(
    "SELECT id,result_json FROM operations WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.cleanup'",
    [f.ready.id],
  ))!;
  const altered = JSON.parse(op.result_json);
  altered.destructionReceipts.find(
    (r: any) => r.kind === "network_policy",
  ).networkRules = "removed";
  await f.storage.run("UPDATE operations SET result_json=? WHERE id=?", [
    JSON.stringify(altered),
    op.id,
  ]);
  await expect(
    reader.read(f.consumerId, f.ready.id, query),
  ).rejects.toMatchObject({ code: "conflict" });
});

it.each(["extraAttachment", "publishedHostPort"] as const)(
  "rejects %s on ordinary bridge readback and proves actual pre-ready cleanup",
  async (fault) => {
    const f = await fixture(2, "none", true, [], undefined, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      [fault]: true,
    });
    expect(f.ready.phase).not.toBe("ready");
    const query = {
      leaseId: f.ready.lease!.id,
      generation: f.ready.lease!.generation,
    };
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
      expectedGeneration: query.generation,
    });
    await f.worker.reconcileCleanupLane();
    expect(
      await cleanupProofReader(f).read(f.consumerId, f.ready.id, query),
    ).toMatchObject({
      version: "1.1",
      outcome: "reclaimed",
      receipts: expect.any(Array),
    });
    expect(f.transport.deletes).toHaveLength(3);
    expect(f.networkResult).not.toHaveBeenCalled();
  },
);

it.each([
  "networkDriver",
  "gatewayMissingTun",
  "gatewayForwardingDisabled",
] as const)(
  "keeps required ordinary bridge/gateway %s readback and failed-start cleanup",
  async (fault) => {
    const f = await fixture(3, "none", true, [], groupRecipe, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      ...(fault === "networkDriver"
        ? { networkDriver: "macvlan" }
        : { [fault]: true }),
    });
    expect(f.ready.phase).not.toBe("ready");
    const query = {
      leaseId: f.ready.lease!.id,
      generation: f.ready.lease!.generation,
    };
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
      expectedGeneration: query.generation,
    });
    await f.worker.reconcileCleanupLane();
    expect(
      await cleanupProofReader(f).read(f.consumerId, f.ready.id, query),
    ).toMatchObject({
      version: "1.1",
      outcome: "reclaimed",
      providerCleanup: "complete",
    });
    expect(f.networkResult).not.toHaveBeenCalled();
  },
);

it("keeps an unchanged healthy Docker node usable after only its capability report date passes", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipReserve: true,
  });
  await f.storage.run(
    "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.expiresAt',?)",
    [new Date(f.clock() + 1).toISOString()],
  );
  const saved = (await f.storage.get<{ capabilities_json: string }>(
    "SELECT capabilities_json FROM nodes",
  ))!.capabilities_json;
  f.advance(2);
  // Same actual synthetic Engine and proof. Independently fresh live observations
  // isolate the report-date predicate, without borrowing a real service or lease.
  await f.storage.run(
    "UPDATE nodes SET observed_health='healthy',observed_at_ms=?",
    [f.clock()],
  );
  await f.storage.run(
    "UPDATE system_maintenance SET runtime_disks_json=json_object((SELECT id FROM nodes),json(?))",
    [
      JSON.stringify({
        state: "healthy",
        observedAtMs: f.clock(),
        availableMiB: 100000,
        reserveMiB: 128,
      }),
    ],
  );
  const preview = await f.tickets.preview(f.consumerId, {
    image: { versionId: f.ready.pinnedImageVersionId },
    networkProfileId: f.networkId,
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
    access: { protocol: "none" },
  });
  expect(preview.reasons).not.toContain("capabilities_expired");
  expect(preview.availability, JSON.stringify(preview)).toBe("available");
  expect((await f.tickets.reserveNext())?.ticketId).toBe(f.ready.id);
  await f.worker.reconcile();
  expect((await f.queries.get(f.consumerId, f.ready.id))!.phase).toBe("ready");
  expect(
    (await f.storage.get<{ capabilities_json: string }>(
      "SELECT capabilities_json FROM nodes",
    ))!.capabilities_json,
  ).toBe(saved);
  const ticket = (await f.queries.get(f.consumerId, f.ready.id))!;
  await f.tickets.cancel(ticket.id, f.consumerId, "consumer_release", {
    expectedGeneration: ticket.lease!.generation,
  });
  await f.worker.reconcileCleanupLane();
  expect((await f.queries.get(f.consumerId, ticket.id))!.phase).toBe(
    "released",
  );
});

it("recovers ordinary Docker provisioning after five transient manifest failures within the same frozen deadline", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipProvision: true,
  });
  const operation = (await f.storage.get<{ id: string }>(
    "SELECT id FROM operations WHERE kind='allocation.provision'",
  ))!;
  const original = f.transport.fetcher.getMockImplementation()!;
  let failed = 0;
  f.transport.fetcher.mockImplementation(
    async (...args: Parameters<typeof original>) => {
      if (
        new URL(String(args[0])).pathname.includes("/distribution/") &&
        failed++ < 5
      )
        throw new Error("synthetic temporary manifest transport failure");
      return original(...args);
    },
  );
  for (let i = 0; i < 5; i++) {
    await f.worker.run(operation.id);
    // Isolate the attempt predicate; no service, clock or deadline is changed.
    await f.storage.run("UPDATE operations SET next_check_at_ms=? WHERE id=?", [
      f.clock(),
      operation.id,
    ]);
  }
  expect((await f.queries.get(f.consumerId, f.ready.id))!.phase).not.toBe(
    "ready",
  );
  await f.worker.run(operation.id);
  const ready = (await f.queries.get(f.consumerId, f.ready.id))!;
  expect(ready.phase).toBe("ready");
  expect(
    f.transport.fetcher.mock.calls.filter(([url]) =>
      new URL(String(url)).pathname.endsWith("/containers/create"),
    ),
  ).toHaveLength(1);
  await f.tickets.cancel(ready.id, f.consumerId, "consumer_release", {
    expectedGeneration: ready.lease!.generation,
  });
  await f.worker.reconcileCleanupLane();
  expect(
    (
      await cleanupProofReader(f).read(f.consumerId, ready.id, {
        leaseId: ready.lease!.id,
        generation: ready.lease!.generation,
      })
    ).providerCleanup,
  ).toBe("complete");
});

it("clears the VNC secret and releases a returned lease only after confirmed Docker absence", async () => {
  const f = await fixture(0, "vnc");
  const lease = f.ready.lease!;
  const allocation = f.ready.environmentId!;
  const accessRef = () =>
    f.storage.get<{ access_secret_ref: string | null }>(
      "SELECT access_secret_ref FROM allocations WHERE id=?",
      [allocation],
    );
  const ref = (await accessRef())!.access_secret_ref!;
  const secrets = f.vncSecrets!;
  const password = await secrets.get(ref);
  expect(f.probeVnc).toHaveBeenCalledWith(
    "192.0.2.1",
    expect.any(Number),
    password,
  );
  expect(
    [...f.transport.containers.values()][0]?.NetworkSettings.Ports,
  ).toHaveProperty("5900/tcp");

  await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
    expectedGeneration: lease.generation,
  });
  vi.spyOn(secrets, "remove").mockRejectedValueOnce(
    new Error("fixture credential store failure"),
  );
  await f.worker.reconcileCleanupLane();
  expect(f.transport.containers.size).toBe(0);
  expect(await secrets.get(ref)).toBe(password);
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe(
    "releasing",
  );
  f.advance(60_000);
  await f.worker.reconcileCleanupLane();
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe(
    "released",
  );
  expect(await accessRef()).toEqual({ access_secret_ref: null });
  await expect(secrets.get(ref)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(
    new SQLiteAccessMaterialStore(f.storage, secrets, f.clock).getOrCreateVnc(
      allocation,
    ),
  ).rejects.toThrow("allocation is not active");
  expect(await accessRef()).toEqual({ access_secret_ref: null });
});

it("keeps claim, renew and cleanup independent of historical Docker report dates", async () => {
  const f = await fixture(2, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
  });
  await f.storage.run(
    "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.expiresAt',?)",
    [new Date(f.clock() - 1).toISOString()],
  );
  const leases = createLeaseService(f.storage, f.clock);
  await leases.renew(f.consumerId, f.ready.id, "claim-after-report-date", {
    generation: f.ready.lease!.generation,
    expectedLeaseVersion: f.ready.lease!.version,
  });
  await leases.reconcilePending();
  let ready = (await f.queries.get(f.consumerId, f.ready.id))!;
  expect(ready.lease!.claimedAt).not.toBeNull();
  await leases.renew(f.consumerId, ready.id, "renew-after-report-date", {
    generation: ready.lease!.generation,
    expectedLeaseVersion: ready.lease!.version,
    requestedSeconds: 900,
  });
  await leases.reconcilePending();
  ready = (await f.queries.get(f.consumerId, ready.id))!;
  await f.tickets.cancel(ready.id, f.consumerId, "consumer_release", {
    expectedGeneration: ready.lease!.generation,
  });
  await f.worker.reconcileCleanupLane();
  expect(
    (
      await cleanupProofReader(f).read(f.consumerId, ready.id, {
        leaseId: ready.lease!.id,
        generation: ready.lease!.generation,
      })
    ).providerCleanup,
  ).toBe("complete");
});

it("accepts explicit public preparation deadlines beyond omitted service defaults", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipReserve: true,
  });
  await f.tickets.cancel(f.ready.id, f.consumerId);
  const request = await f.tickets.acquire(
    f.consumerId,
    "explicit-longer-preparation",
    {
      image: { versionId: f.ready.pinnedImageVersionId },
      networkProfileId: f.networkId,
      resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
      access: { protocol: "none" },
      lease: { queueTimeoutSeconds: 3600, provisioningTimeoutSeconds: 2400 },
    },
  );
  const row = (await f.storage.get<{ request_json: string }>(
    "SELECT request_json FROM tickets WHERE id=?",
    [request.ticketId],
  ))!;
  expect(JSON.parse(row.request_json).lease).toMatchObject({
    queueTimeoutSeconds: 3600,
    provisioningTimeoutSeconds: 2400,
  });
  await f.tickets.cancel(request.ticketId, f.consumerId);
});

it("runs the existing queue by Docker reservations with independent runtime limits and owner-scoped returns", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipReserve: true,
  });
  await f.tickets.cancel(f.ready.id, f.consumerId);
  const app = await buildApp(
    loadConfig({
      DATA_DIR: f.dir,
      HITCHLET_LOGTO_FILE: f.logtoFile,
      LOG_LEVEL: "silent",
      EXECUTION_MODE: "docker",
      HITCHLET_SECRET_KEY_FILE: join(f.dir, "synthetic-unused.key"),
    }),
    { storage: f.storage },
  );
  try {
    const fetchController: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const reply = await app.inject({
        method: request.method as "GET" | "POST" | "PUT",
        url: url.pathname + url.search,
        headers: Object.fromEntries(request.headers),
        ...(request.body ? { payload: await request.text() } : {}),
      });
      return new Response(reply.body, {
        status: reply.statusCode,
        headers: { "content-type": "application/json" },
      });
    };
    const admin = new HitchletClient("https://controller.test", {
      auth: { kind: "bearer", token: f.adminToken },
      fetch: fetchController,
    });
    const sdk = new HitchletClient("https://controller.test", {
      auth: { kind: "bearer", token: f.consumerToken },
      fetch: fetchController,
    });
    const stored = (await admin.admin.management.consumers()).find(
      ({ id }) => id === f.consumerId,
    )!;
    const { id, version, updatedAtMs: _updated, ...consumer } = stored;
    const quota = {
      ...consumer.quota,
      maxActiveTickets: null,
      maxQueuedTickets: null,
      defaultQueueTimeoutSeconds: null,
      maxResources: { ...consumer.quota.maxResources, cpuMillis: 6000 },
    };
    await admin.admin.management.updateConsumer(
      id,
      {
        ...consumer,
        quota,
        expectedVersion: version,
      },
      "capacity-only-policy",
    );
    expect(
      (await admin.admin.management.consumers()).find(
        (entry) => entry.id === id,
      )?.quota,
    ).toEqual(quota);

    const reserved = { cpuMillis: 1000, memoryMiB: 512, scratchMiB: 0 };
    const limits = { cpuMillis: 1500, memoryMiB: 1024, scratchMiB: 0 };
    const request = {
      image: { versionId: f.ready.pinnedImageVersionId },
      networkProfileId: f.networkId,
      resources: { ...reserved, limits },
      access: { protocol: "none" as const },
    };
    const receipts = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        sdk.tickets.acquire(request, {
          idempotencyKey: `capacity-only-${index}`,
        }),
      ),
    );
    expect(new Set(receipts.map(({ ticket }) => ticket.id)).size).toBe(12);
    expect(receipts[0]?.ticket).toMatchObject({
      status: "pending",
      progress: "queued",
      queueDeadline: null,
      environmentId: null,
      lease: null,
      provisioningDeadline: null,
      acceptedRequest: {
        resources: { request: reserved, limit: limits },
        lease: { queueTimeoutSeconds: null },
      },
    });
    await expect(
      sdk.tickets.acquire(
        {
          ...request,
          resources: { ...reserved, limits: { ...limits, memoryMiB: 1152 } },
        },
        { idempotencyKey: "capacity-only-0" },
      ),
    ).rejects.toMatchObject({ code: "idempotency_key_reused" });

    const allocations = [
      await f.tickets.reserveNext(),
      await f.tickets.reserveNext(),
      await f.tickets.reserveNext(),
    ];
    const checked = await sdk.tickets.get(receipts[0]!.ticket.id);
    expect(
      allocations.filter(Boolean),
      JSON.stringify(checked.scheduling),
    ).toHaveLength(3);
    expect(await f.tickets.reserveNext()).toBeNull();
    const activeIds = new Set(allocations.map((row) => row!.ticketId));
    const waiting = receipts.filter(({ ticket }) => !activeIds.has(ticket.id));
    const [{ ticket: cancelled }, ...remaining] = waiting;
    expect((await sdk.tickets.get(cancelled.id)).scheduling.availability).toBe(
      "temporarily_unavailable",
    );
    const end = { idempotencyKey: "cancel-waiting" };
    expect(await sdk.tickets.end(cancelled.id, end)).toMatchObject({
      id: cancelled.id,
      status: "closed",
      terminalReason: "consumer_cancel",
      cleanupStatus: "not_needed",
      lease: null,
      environmentId: null,
    });
    expect(await sdk.tickets.end(cancelled.id, end)).toMatchObject({
      status: "closed",
      id: cancelled.id,
    });
    expect(
      await f.storage.get("SELECT id FROM allocations WHERE ticket_id=?", [
        cancelled.id,
      ]),
    ).toBeUndefined();

    await f.worker.reconcile();
    const leases = createLeaseService(f.storage, f.clock);
    await createConsumerTicketLifecycle(f.storage, leases, f.clock).reconcile();
    expect(await leases.reconcilePending()).toBe(3);
    expect(
      await f.storage.get(
        "SELECT sum(cpu_millis) AS cpu, sum(memory_mib) AS memory FROM capacity_claims WHERE state<>'released'",
      ),
    ).toEqual({ cpu: 3000n, memory: 1536n });
    expect(
      [...f.transport.containers.values()].map(({ HostConfig }) => [
        HostConfig.CpuQuota,
        HostConfig.Memory,
      ]),
    ).toEqual(Array.from({ length: 3 }, () => [150000, 1024 * 1024 * 1024]));

    const activeId = allocations[0]!.ticketId;
    const original = await sdk.tickets.get(activeId);
    const returnKey = { idempotencyKey: "release-ready-capacity" };
    expect(await sdk.tickets.end(activeId, returnKey)).toMatchObject({
      status: "closing",
      terminalReason: "consumer_release",
    });
    expect(await f.tickets.reserveNext()).toBeNull();
    f.advance(Math.max(0, Date.now() - f.clock()));
    expect(await f.worker.reconcileCleanupLane()).toBe(1);
    const query = {
      leaseId: original.lease!.id,
      generation: original.lease!.generation,
    };
    const cleanup = await sdk.ticketEvidence.cleanupProof(activeId, query);
    expect(cleanup).toMatchObject({
      ticketId: activeId,
      leaseId: query.leaseId,
      allocationId: original.environmentId,
      providerCleanup: "complete",
      claimState: "released",
    });
    expect(await sdk.tickets.end(activeId, returnKey)).toMatchObject({
      status: "closed",
      id: activeId,
      environmentId: original.environmentId,
    });

    const successor = (await f.tickets.reserveNext())!;
    const index = receipts.findIndex(
      ({ ticket }) => ticket.id === successor.ticketId,
    );
    expect(
      remaining.some(({ ticket }) => ticket.id === successor.ticketId),
    ).toBe(true);
    const firstRead = await sdk.tickets.get(successor.ticketId);
    expect(firstRead.lease?.id).toBeTruthy();
    const retry = await sdk.tickets.acquire(request, {
      idempotencyKey: `capacity-only-${index}`,
    });
    expect(retry.ticket).toMatchObject({
      id: successor.ticketId,
      environmentId: firstRead.environmentId,
      lease: { id: firstRead.lease!.id },
      progress: "preparing",
    });
    await f.worker.reconcile();
    await createConsumerTicketLifecycle(f.storage, leases, f.clock).reconcile();
    await leases.reconcilePending();
    expect(await sdk.tickets.get(successor.ticketId)).toMatchObject({
      id: successor.ticketId,
      environmentId: successor.allocationId,
      lease: { id: firstRead.lease!.id },
      status: "ready",
    });

    const explicit = (
      await sdk.tickets.acquire(
        { ...request, lease: { queueTimeoutSeconds: 1 } },
        { idempotencyKey: "explicit-business-wait" },
      )
    ).ticket;
    expect(explicit.queueDeadline).toBeTruthy();
    f.advance(31 * 60_000);
    await f.worker.reconcileExpiries();
    expect(await sdk.tickets.get(explicit.id)).toMatchObject({
      id: explicit.id,
      phase: "released",
      terminalReason: "queue_timeout",
    });
    const unbounded = remaining.find(
      ({ ticket }) => ticket.id !== successor.ticketId,
    )!.ticket;
    expect(await sdk.tickets.get(unbounded.id)).toMatchObject({
      id: unbounded.id,
      progress: "queued",
      queueDeadline: null,
    });
  } finally {
    await app.close();
  }
}, 20_000);

it("defers a pending startup without delaying another lease or recreating the original container", async () => {
  const blocked = new Set<string>();
  let interruptAgent = false;
  let interruptStorage = false;
  const f = await fixture(1, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipProvision: true,
    toolSession: { required: ["node@24.22.3"] },
    toolStartupReady: (allocationId) => {
      if (!blocked.has(allocationId)) return true;
      if (interruptAgent) {
        interruptAgent = false;
        throw new RuntimeAgentTransportError(true);
      }
      return false;
    },
    toolStorageInterrupted: () => {
      const interrupted = interruptStorage;
      interruptStorage = false;
      return interrupted;
    },
  });
  const firstAllocation = f.ready.environmentId!;
  blocked.add(firstAllocation);
  const provision = () =>
    f.storage.get<{ state: string; result_json: string }>(
      "SELECT state,result_json FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [firstAllocation],
    );
  const firstReads = () =>
    f.toolPackAction.mock.calls.filter(
      ([action]) =>
        action.kind === RuntimeToolPackKind.Ready &&
        action.allocationId === firstAllocation,
    );
  await f.worker.reconcile();
  const original = [...f.transport.containers.values()][0]!;
  expect(firstReads()).toHaveLength(1);
  expect(JSON.parse((await provision())!.result_json)).toMatchObject({
    diagnostic: "container_startup_tools_pending",
    awaitedDockerReadiness: true,
  });

  const second = await f.tickets.acquire(f.consumerId, "independent-startup", {
    image: { versionId: f.ready.pinnedImageVersionId },
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
    access: { protocol: "none" },
    networkProfileId: f.networkId,
  });
  await f.tickets.reserveNext();
  f.advance(2_000);
  await f.worker.reconcile();
  expect((await f.queries.get(f.consumerId, second.ticketId))?.phase).toBe(
    "ready",
  );
  expect(firstReads()).toHaveLength(2);
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt === 3) interruptAgent = true;
    if (attempt === 4) interruptStorage = true;
    f.advance(2_000);
    await f.worker.reconcile();
    expect((await provision())?.state).toBe("unknown");
    if (attempt === 3 || attempt === 4)
      expect(JSON.parse((await provision())!.result_json)).toMatchObject({
        diagnostic: "container_runtime_readiness_unconfirmed",
      });
  }
  expect(firstReads()).toHaveLength(7);
  expect(startCalls(f)).toHaveLength(2);
  expect(f.transport.containers.get(original.Id)).toBe(original);
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe(
    "provisioning",
  );

  blocked.clear();
  f.advance(2_000);
  await f.worker.reconcile();
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe("ready");
  expect(startCalls(f)).toHaveLength(2);
  expect(f.transport.containers.get(original.Id)).toBe(original);
});

it("preserves a queued and slowly provisioning original without consumer deadlines", async () => {
  let startupReady = false;
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipReserve: true,
    toolSession: { required: ["node@24.22.3"] },
    toolStartupReady: () => startupReady,
  });
  f.advance(45 * 60_000);
  await f.worker.reconcileBeforeScheduling();
  expect(await f.queries.get(f.consumerId, f.ready.id)).toMatchObject({
    phase: "queued",
    queueDeadline: null,
    provisioningDeadline: null,
    lease: null,
  });
  await f.storage.run("UPDATE nodes SET observed_at_ms=?", [f.clock()]);
  await f.tickets.reserveNext();
  await f.worker.reconcile();
  expect(startCalls(f)).toHaveLength(1);
  expect(await f.queries.get(f.consumerId, f.ready.id)).toMatchObject({
    phase: "provisioning",
    provisioningDeadline: null,
  });
  f.advance(21 * 60_000);
  await f.storage.run("UPDATE nodes SET observed_at_ms=?", [f.clock()]);
  startupReady = true;
  await f.worker.reconcileBeforeScheduling();
  await f.worker.reconcile();
  expect(startCalls(f)).toHaveLength(1);
  expect(await f.queries.get(f.consumerId, f.ready.id)).toMatchObject({
    phase: "ready",
    provisioningDeadline: null,
    lease: { generation: 1 },
  });
});

it("returns a lease whose startup tools remain pending at the provisioning deadline", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipProvision: true,
    provisioningTimeoutSeconds: 1200,
    toolSession: { required: ["node@24.22.3"] },
    toolStartupReady: () => false,
  });
  await f.worker.reconcile();
  expect(startCalls(f)).toHaveLength(1);
  const waiting = (await f.queries.get(f.consumerId, f.ready.id))!;
  expect(waiting.phase).toBe("provisioning");
  f.advance(Date.parse(waiting.provisioningDeadline!) - f.clock() + 1);
  await f.worker.reconcileBeforeScheduling();
  await f.worker.reconcileCleanupLane();
  const expired = await f.queries.get(f.consumerId, waiting.id);
  expect(expired?.readyAt).toBeNull();
  expect(expired?.cleanupStatus).toBe("complete");
  expect(f.transport.containers.size).toBe(0);
  expect(startCalls(f)).toHaveLength(1);
  expect(f.toolPackAction).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: RuntimeToolPackKind.Release,
      allocationId: waiting.environmentId,
    }),
  );
});

it("keeps the delivered Docker group's ownership audit available during an application health failure", async () => {
  const faults = {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    entrypointHealth: { test: ["CMD", "/fixture-probe"], status: "healthy" },
  };
  const f = await fixture(3, "none", true, [], groupRecipe, faults);
  faults.entrypointHealth.status = "unhealthy";
  f.advance(31_000);
  await f.worker.reconcile();
  const provision = await f.storage.get<{
    state: string;
    reason: string | null;
  }>(
    `SELECT json_extract(result_json,'$.integrity.state') AS state,
       json_extract(result_json,'$.integrity.reason') AS reason
     FROM operations WHERE kind='allocation.provision'`,
  );
  expect(provision).toMatchObject({ state: "healthy", reason: null });
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe("ready");
});

it.each(["native_missing", "storage_changed"] as const)(
  "keeps the original lease through unknown mount evidence and terminates proven %s",
  async (loss) => {
    let observe = (mounts: RuntimeStorageResult["mounts"]) => mounts;
    const f = await fixture(2, "none", true, [], undefined, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      auditMounts: (mounts) => observe(mounts),
    });
    const id = f.ready.id;
    const generation = f.ready.lease!.generation;
    const original = [...f.transport.containers.keys()][0]!;
    const audit = async () => {
      f.advance(31_000);
      await f.worker.reconcile();
      return f.storage
        .get(`SELECT json_extract(result_json,'$.integrity.state') AS state,
        json_extract(result_json,'$.integrity.reason') AS reason
        FROM operations WHERE kind='allocation.provision'`);
    };
    for (const [fault, expected] of [
      [
        new RuntimeAgentTransportError(false, "CERT_HAS_EXPIRED"),
        "CERT_HAS_EXPIRED",
      ],
      [
        new RuntimeAgentTransportError(true),
        "runtime_agent_transport_unavailable",
      ],
      [
        new RuntimeAgentResponseError(401),
        "runtime_agent_authentication_failed",
      ],
      [null, "storage_evidence_unverified"],
    ] as const) {
      observe = () => {
        if (fault) throw fault;
        return [];
      };
      expect(await audit()).toEqual({ state: "unknown", reason: expected });
      expect(await f.queries.get(f.consumerId, id)).toMatchObject({
        phase: "ready",
        terminalReason: null,
        lease: { id: f.ready.lease!.id, generation },
      });
      expect(f.transport.containers.has(original)).toBe(true);
      expect(f.transport.deletes).toEqual([]);
      expect(await f.storage.get("SELECT state FROM capacity_claims")).toEqual({
        state: "committed",
      });
    }
    observe = (mounts) => mounts;
    expect(await audit()).toEqual({ state: "healthy", reason: null });
    if (loss === "native_missing") {
      // Simulate a complete native inventory that no longer contains this container.
      expect(f.transport.containers.delete(original)).toBe(true);
      observe = () => {
        throw new RuntimeAgentTransportError(false, "CERT_HAS_EXPIRED");
      };
    } else {
      observe = (mounts) =>
        mounts.map((m, index) =>
          index === 0
            ? { ...m, sourceValidationEvidenceId: "changed:" + m.grantId }
            : m,
        );
    }
    await audit();
    expect(await f.queries.get(f.consumerId, id)).toMatchObject({
      phase: "releasing",
      terminalReason: "resource_lost",
    });
    expect(
      (
        await f.storage.get<{ payload_json: string }>(
          "SELECT payload_json FROM events WHERE aggregate_id=? AND event_type='ticket.terminated'",
          [id],
        )
      )?.payload_json,
    ).toContain(
      loss === "native_missing"
        ? "RESOURCE_OBJECT_MISSING"
        : "STORAGE_SOURCE_CHANGED",
    );
  },
);

it("keeps slow tool cleanup off dispatch and releases the original capacity beyond the first claim window", async () => {
  const enteredRelease = Promise.withResolvers<void>();
  const completeRelease = Promise.withResolvers<void>();
  const readCleanup = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.storage.get<{
      state: string;
      attempt_count: bigint;
      locked_until_ms: bigint | null;
    }>(
      "SELECT state,attempt_count,locked_until_ms FROM operations WHERE kind='allocation.cleanup'",
    );
  const releaseTools = vi.fn(() => {
    enteredRelease.resolve();
    return completeRelease.promise;
  });
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: ["node@24.22.3"] },
    cleanupLane: new AbortController().signal,
    releaseTools,
  });
  const lease = f.ready.lease!;
  await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
    expectedGeneration: lease.generation,
  });
  await f.worker.reconcile();
  expect(await readCleanup(f)).toMatchObject({
    state: "planned",
    attempt_count: 0n,
  });

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const cleanup = f.worker.reconcileCleanupLane();
  try {
    await Promise.race([
      enteredRelease.promise,
      cleanup.then(() => {
        throw new Error("Cleanup did not reach the tool release");
      }),
    ]);
    const initial = await readCleanup(f);
    for (const elapsedMs of [10_000, 10_000, 10_000]) {
      f.advance(elapsedMs);
      await vi.advanceTimersByTimeAsync(elapsedMs);
      const renewed = await readCleanup(f);
      expect(Number(renewed?.locked_until_ms)).toBeGreaterThan(
        f.clock() + 20_000,
      );
    }
    f.advance(2_000);
    expect(f.clock()).toBeGreaterThan(Number(initial?.locked_until_ms));
    await f.worker.reconcile();
    expect(await readCleanup(f)).toMatchObject({
      state: "running",
      attempt_count: 1n,
    });
  } finally {
    completeRelease.resolve();
    await cleanup;
    vi.useRealTimers();
  }

  expect(releaseTools).toHaveBeenCalledOnce();
  expect(await readCleanup(f)).toMatchObject({
    state: "succeeded",
    attempt_count: 1n,
  });
  expect(
    await cleanupProofReader(f).read(f.consumerId, f.ready.id, {
      leaseId: lease.id,
      generation: lease.generation,
    }),
  ).toMatchObject({
    claimState: "released",
    providerCleanup: "complete",
    after: { presence: "absent" },
  });
});

it("resumes the original Docker cleanup when authenticated tool release recovers", async () => {
  let expired = false;
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    toolSession: { required: ["node@24.22.3"] },
    releaseTools: () => {
      if (expired)
        throw new RuntimeAgentTransportError(false, "CERT_HAS_EXPIRED");
    },
  });
  const generation = f.ready.lease!.generation;
  await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
    expectedGeneration: generation,
  });
  expired = true;
  await f.worker.reconcileCleanupLane();
  const pending = await f.storage.get<{
    id: string;
    state: string;
    next_check_at_ms: bigint;
  }>(
    "SELECT id,state,next_check_at_ms FROM operations WHERE kind='allocation.cleanup'",
  );
  expect(pending?.state).not.toBe("succeeded");
  expect(f.transport.containers.size).toBe(0);
  expect(await f.queries.get(f.consumerId, f.ready.id)).toMatchObject({
    phase: "releasing",
    cleanupStatus: "blocked",
  });
  expect(await f.storage.get("SELECT state FROM capacity_claims")).toEqual({
    state: "released",
  });
  expired = false;
  f.advance(Number(pending!.next_check_at_ms) - f.clock() + 1);
  await f.worker.reconcileCleanupLane();
  expect(
    await f.storage.get(
      "SELECT id,state FROM operations WHERE kind='allocation.cleanup'",
    ),
  ).toEqual({ id: pending!.id, state: "succeeded" });
  expect(
    await cleanupProofReader(f).read(f.consumerId, f.ready.id, {
      leaseId: f.ready.lease!.id,
      generation,
    }),
  ).toMatchObject({
    cleanupOperationId: pending!.id,
    claimState: "released",
    providerCleanup: "complete",
    after: { presence: "absent" },
  });
});

it("waits for tenant Docker health and delivers the original container after recovery", async () => {
  const faults = {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipProvision: true,
    entrypointHealth: { test: ["CMD", "/fixture-probe"], status: "starting" },
  };
  const f = await fixture(0, "none", true, [], undefined, faults);
  await f.worker.reconcile();
  const original = [...f.transport.containers.values()][0]!;
  expect(original.State.Running).toBe(true);
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe(
    "provisioning",
  );
  faults.entrypointHealth.status = "unhealthy";
  f.advance(2_000);
  await f.worker.reconcile();
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe(
    "provisioning",
  );
  faults.entrypointHealth.status = "healthy";
  f.advance(2_000);
  await f.worker.reconcile();
  expect((await f.queries.get(f.consumerId, f.ready.id))?.phase).toBe("ready");
  expect([...f.transport.containers.values()]).toEqual([original]);
});

it.each(["healthy", "unhealthy", "exited", "deadline", "disabled"] as const)(
  "handles Docker HEALTHCHECK %s in native image validation",
  async (outcome) => {
    const faults: Parameters<typeof fixture>[5] = {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      entrypointHealth: {
        test: outcome === "disabled" ? ["NONE"] : ["CMD", "/fixture-probe"],
        status: "healthy",
      },
    };
    const f = await fixture(0, "none", true, [], undefined, faults);
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: f.ready.lease!.generation,
    });
    await f.worker.reconcileCleanupLane();
    faults.entrypointHealth!.status = "starting";

    const adminId = (await f.storage.get<{ id: string }>(
      "SELECT id FROM consumers WHERE role='admin'",
    ))!.id;
    const nodeId = (await f.storage.get<{ id: string }>(
      "SELECT id FROM nodes",
    ))!.id;
    const admin = createInventoryAdmin(f.storage, {
      now: f.clock,
      dockerFactsForRevision: async () => {
        throw new Error("Unexpected discovery");
      },
    });
    const draft = await admin.createDraft({
      name: "synthetic native healthcheck",
      version: "1",
      architecture: "amd64",
      artifactRef: "docker.io/example/node@sha256:" + "a".repeat(64),
      digest: "sha256:" + "a".repeat(64),
      minimumResources: { cpuMillis: 100, memoryMiB: 128, scratchMiB: 0 },
      bootstrap: {
        mechanism: "hitchlet-container-entrypoint-v1",
        contractVersion: "1",
        identityReset: true,
      },
      access: {
        accessProtocols: [],
        ports: [],
        account: "workspace",
        allowedSourceCidrs: [],
        discovery: "none",
        readiness: "container-running",
      },
      authorizedConsumerIds: [adminId, f.consumerId],
    });
    const run = await admin.scheduleValidation({
      versionId: draft.versionId,
      imageArtifactId: draft.artifactId,
      requestedBy: adminId,
      nodeId,
      networkProfileId: f.networkId,
      storage: [],
      deadlineSeconds: 120,
      resources: {
        request: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        limit: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        isolation: "shared_kernel",
        scratchEnforcement: "best_effort",
        accelerators: [],
      },
    });
    const readProvision = async () =>
      (await f.storage.get<{ state: string; result_json: string }>(
        "SELECT state,result_json FROM operations WHERE id=?",
        [run.operationId!],
      ))!;
    const readClaim = async () =>
      await f.storage.get(
        "SELECT state FROM capacity_claims WHERE allocation_id=?",
        [run.allocationId!],
      );
    const startCalls = () =>
      f.transport.fetcher.mock.calls.filter(
        ([url, init]) =>
          init?.method === "POST" && String(url).endsWith("/start"),
      ).length;
    const previousStarts = startCalls();
    await f.worker.reconcile();
    expect(startCalls()).toBe(previousStarts + 1);

    if (outcome !== "disabled") {
      const original = [...f.transport.containers.values()][0]!;
      expect(original.State.Running).toBe(true);
      expect((await readProvision()).state).toBe("unknown");
      expect(JSON.parse((await readProvision()).result_json)).toMatchObject({
        diagnostic: "container_healthcheck_pending",
        awaitedDockerReadiness: true,
      });
      expect(await admin.getValidation(run.validationId)).toMatchObject({
        state: "running",
        testOutcome: "pending",
      });
      expect(await readClaim()).toEqual({ state: "reserved" });
      await f.worker.reconcileCleanupLane();
      expect(f.transport.containers.get(original.Id)).toBe(original);
      if (outcome === "healthy") {
        // A valid starting result can outlive the ordinary error retry count.
        for (let index = 0; index < 6; index++) {
          f.advance(2_000);
          await f.worker.reconcile();
          expect((await readProvision()).state).toBe("unknown");
        }
        faults.entrypointHealth!.status = "healthy";
      } else if (outcome === "unhealthy") {
        faults.entrypointHealth!.status = "unhealthy";
      } else if (outcome === "exited") {
        original.State = { Running: false, Status: "exited", ExitCode: 1 };
      } else {
        f.advance(120_000);
        // Even a late successful probe cannot pass at the deadline.
        faults.entrypointHealth!.status = "healthy";
      }
      f.advance(2_000);
      await f.worker.reconcileBeforeScheduling();
    }
    expect(startCalls()).toBe(previousStarts + 1);
    await f.worker.reconcileCleanupLane();
    const succeeded = outcome === "healthy" || outcome === "disabled";
    const result = await admin.getValidation(run.validationId);
    expect(result).toMatchObject({
      state: succeeded ? "succeeded" : "failed",
      testOutcome: succeeded ? "passed" : "failed",
      cleanupStatus: "complete",
    });
    if (!succeeded) {
      expect(result.checks).toMatchObject({
        terminationReason:
          outcome === "deadline" ? "deadline_exceeded" : "execution_failed",
        failureEvidence: {
          lastResult: {
            diagnostic: {
              deadline: "container_healthcheck_pending",
              unhealthy: "container_healthcheck_unhealthy",
              exited: "container_process_exited",
            }[outcome],
          },
        },
      });
    }
    expect(await readClaim()).toEqual({ state: "released" });
    expect(f.transport.containers.size).toBe(0);
  },
);

it.each(["recover", "deadline"] as const)(
  "retains safe manifest failure through the formal validation query and %s without changing lifecycle",
  async (outcome) => {
    const faults: Parameters<typeof fixture>[5] = {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
    };
    const f = await fixture(0, "none", true, [], undefined, faults);
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: f.ready.lease!.generation,
    });
    await f.worker.reconcileCleanupLane();
    const adminId = (await f.storage.get<{ id: string }>(
      "SELECT id FROM consumers WHERE role='admin'",
    ))!.id;
    const nodeId = (await f.storage.get<{ id: string }>(
      "SELECT id FROM nodes",
    ))!.id;
    const admin = createInventoryAdmin(f.storage, {
      now: f.clock,
      dockerFactsForRevision: async () => {
        throw new Error("Unexpected discovery");
      },
    });
    const draft = await admin.createDraft({
      name: "synthetic manifest retry",
      version: "1",
      architecture: "amd64",
      artifactRef: "docker.io/example/node@sha256:" + "a".repeat(64),
      digest: "sha256:" + "a".repeat(64),
      minimumResources: { cpuMillis: 100, memoryMiB: 128, scratchMiB: 0 },
      bootstrap: {
        mechanism: "hitchlet-container-entrypoint-v1",
        contractVersion: "1",
        identityReset: true,
      },
      access: {
        accessProtocols: [],
        ports: [],
        account: "workspace",
        allowedSourceCidrs: [],
        discovery: "none",
        readiness: "container-running",
      },
      authorizedConsumerIds: [adminId, f.consumerId],
    });
    const run = await admin.scheduleValidation({
      versionId: draft.versionId,
      requestedBy: adminId,
      imageArtifactId: draft.artifactId,
      nodeId,
      networkProfileId: f.networkId,
      storage: [],
      deadlineSeconds: 120,
      resources: {
        request: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        limit: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        isolation: "shared_kernel",
        scratchEnforcement: "best_effort",
        accelerators: [],
      },
    });
    expect(run.scheduler).toBe("queued");
    faults.manifestFailure = {
      status: 500,
      body: JSON.stringify({
        message:
          "Get https://example.invalid/PRIVATE_PATH?token=PRIVATE_TOKEN: connection refused",
      }),
    };
    await f.worker.reconcile();
    const original = (await f.storage.get<{
      id: string;
      state: string;
      result_json: string;
    }>(
      "SELECT o.id,o.state,o.result_json FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.image_validation_id=? AND o.kind='allocation.provision'",
      [run.validationId],
    ))!;
    const failure = {
      provider: "docker",
      operationId: original.id,
      stage: "manifest",
      category: "connection_refused",
      statusCode: 500,
      observedAtMs: f.clock(),
      attempt: 1,
      operation: "provision",
    };
    expect(JSON.parse(original.result_json)).toMatchObject({
      code: "operation_pending",
      diagnostic: "execution_error",
      firstExecutionFailure: failure,
    });
    expect(
      JSON.parse(original.result_json).createEffects.container,
    ).toBeUndefined();
    expect(original.state).toBe("unknown");
    expect(f.transport.containers.size).toBe(0);
    const app = await buildApp(
      loadConfig({
        DATA_DIR: f.dir,
        HITCHLET_LOGTO_FILE: f.logtoFile,
        LOG_LEVEL: "silent",
        EXECUTION_MODE: "docker",
        HITCHLET_SECRET_KEY_FILE: join(f.dir, "synthetic-unused.key"),
      }),
      { storage: f.storage },
    );
    try {
      const sdk = new HitchletClient("https://controller.test", {
        auth: { kind: "bearer", token: f.adminToken },
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const reply = await app.inject({
            method: "GET",
            url: url.pathname + url.search,
            headers: Object.fromEntries(new Headers(init?.headers)),
          });
          return new Response(reply.body, {
            status: reply.statusCode,
            headers: { "content-type": "application/json" },
          });
        },
      });
      expect(
        (await sdk.admin.validation(run.validationId)).checks,
      ).toMatchObject({ firstExecutionFailure: failure });
      if (outcome === "recover") {
        delete faults.manifestFailure;
        f.advance(3000);
        await f.worker.reconcile();
      } else {
        // A later error must not overwrite the first actual failure.
        faults.manifestFailure = { status: 503, body: "PRIVATE_LATER_FAILURE" };
        f.advance(3000);
        await f.worker.reconcile();
        f.advance(120000);
        await f.worker.reconcileBeforeScheduling();
      }
      await f.worker.reconcileCleanupLane();
      const result = await sdk.admin.validation(run.validationId);
      expect(result).toMatchObject({
        state: outcome === "recover" ? "succeeded" : "failed",
        testOutcome: outcome === "recover" ? "passed" : "failed",
        cleanupStatus: "complete",
        checks: { firstExecutionFailure: failure },
      });
      for (const secret of [
        "PRIVATE_PATH",
        "PRIVATE_TOKEN",
        "PRIVATE_LATER_FAILURE",
        "example.invalid",
      ]) {
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(
          (await f.storage.get<{ result_json: string }>(
            "SELECT result_json FROM operations WHERE id=?",
            [original.id],
          ))!.result_json,
        ).not.toContain(secret);
      }
      if (outcome === "recover") {
        const version = (await f.storage.get<{ entity_version: bigint }>(
          "SELECT entity_version FROM image_versions WHERE id=?",
          [draft.versionId],
        ))!;
        expect(
          await new ImagePublicationService(
            new SQLiteImagePublicationStore(f.storage, f.clock),
            async () => true,
            f.clock,
          ).publish(draft.versionId, Number(version.entity_version)),
        ).toMatchObject({ status: "published" });
      }
      expect(f.transport.containers.size).toBe(0);
      expect(f.transport.networks.size).toBe(0);
      expect(
        await f.storage.get(
          "SELECT id FROM capacity_claims WHERE allocation_id=(SELECT id FROM allocations WHERE image_validation_id=?) AND state<>'released'",
          [run.validationId],
        ),
      ).toBeUndefined();
      expect(f.networkResult).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);

it.each([
  [false, "start", "recover"],
  [false, "readiness", "deadline"],
  [true, "start", "deadline"],
  [true, "readiness", "recover"],
] as const)(
  "retains observed process exit through validation and cleanup (group=%s, phase=%s, outcome=%s)",
  async (group, phase, outcome) => {
    const faults: Parameters<typeof fixture>[5] = {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
    };
    const recipe = group
      ? { ...groupRecipe, gateway: { ...groupRecipe.gateway, mountPaths: [] } }
      : undefined;
    const f = await fixture(0, "none", true, [], recipe, faults);
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: f.ready.lease!.generation,
    });
    await f.worker.reconcileCleanupLane();
    const adminId = (await f.storage.get<{ id: string }>(
      "SELECT id FROM consumers WHERE role='admin'",
    ))!.id;
    const nodeId = (await f.storage.get<{ id: string }>(
      "SELECT id FROM nodes",
    ))!.id;
    const admin = createInventoryAdmin(f.storage, {
      now: f.clock,
      dockerFactsForRevision: async () => {
        throw new Error("Unexpected discovery");
      },
    });
    const draft = await admin.createDraft({
      name: "synthetic process exit",
      version: "1",
      architecture: "amd64",
      artifactRef: "docker.io/example/node@sha256:" + "a".repeat(64),
      digest: "sha256:" + "a".repeat(64),
      minimumResources: { cpuMillis: 100, memoryMiB: 128, scratchMiB: 0 },
      bootstrap: {
        mechanism: group
          ? "hitchlet-container-group-entrypoint-v1"
          : "hitchlet-container-entrypoint-v1",
        contractVersion: "1",
        identityReset: true,
      },
      ...(recipe ? { containerGroup: recipe } : {}),
      access: {
        accessProtocols: [],
        ports: [],
        account: "workspace",
        allowedSourceCidrs: [],
        discovery: "none",
        readiness: "container-running",
      },
      authorizedConsumerIds: [adminId, f.consumerId],
    });
    const run = await admin.scheduleValidation({
      versionId: draft.versionId,
      requestedBy: adminId,
      imageArtifactId: draft.artifactId,
      nodeId,
      networkProfileId: f.networkId,
      storage: [],
      deadlineSeconds: 120,
      resources: {
        request: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        limit: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        isolation: "shared_kernel",
        scratchEnforcement: "best_effort",
        accelerators: [],
      },
    });
    expect(run.scheduler).toBe("queued");
    faults.processExit = phase;
    faults.processExitMember = group ? "gateway" : "workload";
    await f.worker.reconcile();
    const original = (await f.storage.get<{
      id: string;
      state: string;
      result_json: string;
    }>(
      "SELECT o.id,o.state,o.result_json FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.image_validation_id=? AND o.kind='allocation.provision'",
      [run.validationId],
    ))!;
    const failure = {
      provider: "docker",
      stage: phase === "start" ? "container_start" : "readiness",
      category: "process_exited",
      reasonCode: "container_process_exited",
      containerState: "exited",
      exitCode: 1,
      oomKilled: false,
      operationId: original.id,
      observedAtMs: f.clock(),
      attempt: 1,
      operation: "provision",
    };
    expect(original.state).toBe("unknown");
    expect(JSON.parse(original.result_json)).toMatchObject({
      code: "operation_pending",
      diagnostic: "execution_error",
      firstExecutionFailure: failure,
    });
    expect(JSON.parse(original.result_json).createEffects.container.state).toBe(
      "observed",
    );
    const native = [...f.transport.containers.values()];
    expect(native).toHaveLength(group ? 2 : 1);
    const exited = native.find((c) => c.State.Status === "exited")!;
    expect(exited.State.ExitCode).toBe(1);
    // This is the real Provider's request body: no validation-only entrypoint or business Env injection.
    expect(exited.Config.Cmd).toEqual([]);
    expect(exited.Config.Entrypoint).toBeUndefined();
    if (!group) expect(exited.Config.Env).toBeUndefined();
    expect(probeSsh).not.toHaveBeenCalled();
    const app = await buildApp(
      loadConfig({
        DATA_DIR: f.dir,
        HITCHLET_LOGTO_FILE: f.logtoFile,
        LOG_LEVEL: "silent",
        EXECUTION_MODE: "docker",
        HITCHLET_SECRET_KEY_FILE: join(f.dir, "synthetic-unused.key"),
      }),
      { storage: f.storage },
    );
    try {
      const sdk = new HitchletClient("https://controller.test", {
        auth: { kind: "bearer", token: f.adminToken },
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const reply = await app.inject({
            method: "GET",
            url: url.pathname + url.search,
            headers: Object.fromEntries(new Headers(init?.headers)),
          });
          return new Response(reply.body, {
            status: reply.statusCode,
            headers: { "content-type": "application/json" },
          });
        },
      });
      expect(
        (await sdk.admin.validation(run.validationId)).checks,
      ).toMatchObject({ firstExecutionFailure: failure });
      expect(
        (await sdk.admin.management.operations()).find(
          (o) => o.id === original.id,
        ),
      ).toMatchObject({ firstExecutionFailure: failure });
      if (outcome === "recover") {
        delete faults.processExit;
        f.advance(3000);
        await f.worker.reconcile();
      } else {
        f.advance(120000);
        await f.worker.reconcileBeforeScheduling();
      }
      await f.worker.reconcileCleanupLane();
      const result = await sdk.admin.validation(run.validationId);
      expect(result).toMatchObject({
        state: outcome === "recover" ? "succeeded" : "failed",
        testOutcome: outcome === "recover" ? "passed" : "failed",
        cleanupStatus: "complete",
        checks: { firstExecutionFailure: failure },
      });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_PROCESS_TEXT");
      expect(
        (await f.storage.get<{ result_json: string }>(
          "SELECT result_json FROM operations WHERE id=?",
          [original.id],
        ))!.result_json,
      ).not.toContain("PRIVATE_PROCESS_TEXT");
      expect(f.transport.containers.size).toBe(0);
      expect(f.transport.networks.size).toBe(0);
      expect(
        await f.storage.get(
          "SELECT id FROM capacity_claims WHERE allocation_id=(SELECT id FROM allocations WHERE image_validation_id=?) AND state<>'released'",
          [run.validationId],
        ),
      ).toBeUndefined();
      expect(f.networkResult).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);

it.each(["create", "start"] as const)(
  "keeps actual container %s failure stage and original unknown-create/cleanup semantics",
  async (stage) => {
    const f = await fixture(0, "none", true, [], undefined, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      containerFailure: stage,
    });
    const row = (await f.storage.get<{ result_json: string }>(
      "SELECT result_json FROM operations WHERE kind='allocation.provision'",
    ))!;
    const result = JSON.parse(row.result_json);
    expect(result.firstExecutionFailure).toMatchObject({
      stage: stage === "create" ? "container_create" : "container_start",
      statusCode: 500,
      category: "http_error",
    });
    expect(row.result_json).not.toContain("PRIVATE_RUNTIME_TEXT");
    const app = await buildApp(
      loadConfig({
        DATA_DIR: f.dir,
        HITCHLET_LOGTO_FILE: f.logtoFile,
        LOG_LEVEL: "silent",
        EXECUTION_MODE: "docker",
        HITCHLET_SECRET_KEY_FILE: join(f.dir, "synthetic-unused.key"),
      }),
      { storage: f.storage },
    );
    try {
      const sdk = new HitchletClient("https://controller.test", {
        auth: { kind: "bearer", token: f.adminToken },
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const reply = await app.inject({
            method: "GET",
            url: url.pathname + url.search,
            headers: Object.fromEntries(new Headers(init?.headers)),
          });
          return new Response(reply.body, {
            status: reply.statusCode,
            headers: { "content-type": "application/json" },
          });
        },
      });
      const operations = await sdk.admin.management.operations();
      const actual = operations.find(
        (o) => o.ticketId === f.ready.id && o.kind === "allocation.provision",
      )!;
      expect(actual).toMatchObject({
        state: "unknown",
        firstExecutionFailure: result.firstExecutionFailure,
      });
      const timeline = await sdk.admin.management.timeline(f.ready.id);
      expect(timeline.operations.find((o) => o.id === actual.id)).toMatchObject(
        { firstExecutionFailure: actual.firstExecutionFailure },
      );
      expect(JSON.stringify(actual)).not.toContain("PRIVATE_RUNTIME_TEXT");
      // Historical failure remains useful after retry success, separately from state.
      await f.storage.run(
        "UPDATE operations SET state='succeeded' WHERE id=?",
        [actual.id],
      );
      expect(
        (await sdk.admin.management.operations()).find(
          (o) => o.id === actual.id,
        ),
      ).toMatchObject({
        state: "succeeded",
        firstExecutionFailure: actual.firstExecutionFailure,
      });
      await f.storage.run("UPDATE operations SET state='unknown' WHERE id=?", [
        actual.id,
      ]);
    } finally {
      await app.close();
    }

    expect(result.createEffects.container.state).toBe(
      stage === "create" ? "unknown" : "observed",
    );
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
      expectedGeneration: f.ready.lease!.generation,
    });
    await f.worker.reconcileCleanupLane();
    if (stage === "create") {
      expect((await f.queries.get(f.consumerId, f.ready.id))!.phase).toBe(
        "releasing",
      );
      expect(
        await f.storage.get(
          "SELECT id FROM capacity_claims WHERE state<>'released'",
        ),
      ).toBeDefined();
    } else {
      expect((await f.queries.get(f.consumerId, f.ready.id))!.phase).toBe(
        "released",
      );
      expect(
        await cleanupProofReader(f).read(f.consumerId, f.ready.id, {
          leaseId: f.ready.lease!.id,
          generation: f.ready.lease!.generation,
        }),
      ).toMatchObject({ version: "1.1", outcome: "reclaimed" });
    }
  },
);

it("retains a Runtime conflict on its original operation without changing pre-ready cleanup", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    skipProvision: true,
  });
  let runtimeRequestId = "",
    runtimeOperationId = "";
  f.networkResult.mockImplementationOnce(async (command) => {
    runtimeRequestId = command.commandId;
    runtimeOperationId = command.operationId;
    throw new RuntimeAgentResponseError(409, {
      provider: "runtime",
      stage: "network_action",
      category: "required_capability_unavailable",
      requestId: command.commandId,
      operationId: command.operationId,
      message:
        "Check the required capability for this selected profile; keep the existing lease tracked.",
    });
  });
  await f.worker.reconcile();
  const operation = (await f.storage.get<{ id: string; result_json: string }>(
    "SELECT id,result_json FROM operations WHERE kind='allocation.provision'",
  ))!;
  expect(JSON.parse(operation.result_json).firstExecutionFailure).toMatchObject(
    {
      provider: "runtime",
      stage: "network_action",
      statusCode: 409,
      operationId: operation.id,
      runtimeOperationId,
      requestId: runtimeRequestId,
    },
  );
  const pending = (await f.queries.get(f.consumerId, f.ready.id))!;
  expect(pending.phase).not.toBe("ready");
  await f.tickets.cancel(pending.id, f.consumerId, "consumer_cancel", {
    expectedGeneration: pending.lease!.generation,
  });
  await f.worker.reconcileCleanupLane();
  expect(
    (
      await cleanupProofReader(f).read(f.consumerId, pending.id, {
        leaseId: pending.lease!.id,
        generation: pending.lease!.generation,
      })
    ).providerCleanup,
  ).toBe("complete");
});

it("retains an opaque execution failure only as its known phase and operation reference", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    skipProvision: true,
  });
  const ready = vi
    .spyOn(DockerEngineProvider.prototype, "ready")
    .mockRejectedValueOnce(new Error("PRIVATE_REQUEST PRIVATE_CREDENTIAL"));
  try {
    await f.worker.reconcile();
  } finally {
    ready.mockRestore();
  }
  const op = (await f.storage.get<{ id: string; result_json: string }>(
    "SELECT id,result_json FROM operations WHERE kind='allocation.provision'",
  ))!;
  expect(JSON.parse(op.result_json).firstExecutionFailure).toMatchObject({
    provider: "execution",
    stage: "provision",
    category: "unclassified_error",
    operationId: op.id,
  });
  expect(op.result_json).not.toContain("PRIVATE");
  expect(JSON.parse(op.result_json).firstExecutionFailure).not.toHaveProperty(
    "statusCode",
  );
  const ticket = (await f.queries.get(f.consumerId, f.ready.id))!;
  await f.tickets.cancel(ticket.id, f.consumerId, "consumer_cancel", {
    expectedGeneration: ticket.lease!.generation,
  });
  await f.worker.reconcileCleanupLane();
  expect(
    (
      await cleanupProofReader(f).read(f.consumerId, ticket.id, {
        leaseId: ticket.lease!.id,
        generation: ticket.lease!.generation,
      })
    ).providerCleanup,
  ).toBe("complete");
});

it.each([false, true])(
  "starts a created bridge lease with empty NetworkID until start (group=%s)",
  async (group) => {
    const f = await fixture(
      group ? 3 : 2,
      "none",
      true,
      [],
      group ? groupRecipe : undefined,
      {
        loseGatewayCreateResponse: false,
        dockerBridge: true,
        createdEmptyNetworkId: true,
      },
    );
    const op = (await f.storage.get<{ result_json: string }>(
      "SELECT result_json FROM operations WHERE kind='allocation.provision'",
    ))!;
    expect(f.ready.phase, op.result_json).toBe("ready");
    expect(startCalls(f)).toHaveLength(group ? 2 : 1);
    if (!group) {
      const calls = f.transport.fetcher.mock.calls;
      const create = calls.findIndex(
        ([u, i]) =>
          i?.method === "POST" &&
          new URL(String(u)).pathname.endsWith("/containers/create"),
      );
      const start = calls.findIndex(
        ([u, i]) =>
          i?.method === "POST" &&
          new URL(String(u)).pathname.endsWith("/start"),
      );
      expect(
        calls
          .slice(create + 1, start)
          .filter(([u]) =>
            /\/containers\/[^/]+\/json$/.test(new URL(String(u)).pathname),
          ),
      ).toHaveLength(1);
      expect(
        calls.some(([u]) => new URL(String(u)).pathname.endsWith("/connect")),
      ).toBe(false);
    }
    const query = {
      leaseId: f.ready.lease!.id,
      generation: f.ready.lease!.generation,
    };
    expect(
      await readyProofReader(f).read(f.consumerId, f.ready.id, query),
    ).toMatchObject({ completeness: "complete" });
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_release", {
      expectedGeneration: query.generation,
    });
    await f.worker.reconcileCleanupLane();
    expect(
      await cleanupProofReader(f).read(f.consumerId, f.ready.id, query),
    ).toMatchObject({ providerCleanup: "complete" });
    expect(f.transport.deletes).toHaveLength(group ? 5 : 3);
    expect(f.networkResult).not.toHaveBeenCalled();
  },
);
function startCalls(f: Awaited<ReturnType<typeof fixture>>) {
  return f.transport.fetcher.mock.calls.filter(
    ([u, init]) =>
      init?.method === "POST" && new URL(String(u)).pathname.endsWith("/start"),
  );
}

it.each([false, true])(
  "accepts missing created endpoint ID using the owned %s ID/name and verifies running attachment",
  async (byId) => {
    const f = await fixture(0, "none", true, [], undefined, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      createdMissingNetworkId: true,
      networkModeAsId: byId,
    });
    expect(f.ready.phase).toBe("ready");
    expect(startCalls(f)).toHaveLength(1);
  },
);

it.each([
  ["createdForeignNetworkId", "container_network_id_mismatch", 0],
  ["wrongNetworkMode", "container_network_mode_mismatch", 0],
  ["createdWrongNetworkKey", "container_network_attachment_mismatch", 0],
  ["empty_running_id", "container_network_id_mismatch", 1],
  ["foreign_running_id", "container_network_id_mismatch", 1],
  ["startedOutsideAddress", "container_network_address_mismatch", 1],
] as const)(
  "retains wrong-network rejection with a safe reason (%s)",
  async (fault, reason, starts) => {
    const f = await fixture(0, "none", true, [], undefined, {
      loseGatewayCreateResponse: false,
      dockerBridge: true,
      createdEmptyNetworkId: true,
      ...(fault === "empty_running_id"
        ? { startedNetworkId: "empty" as const }
        : fault === "foreign_running_id"
          ? { startedNetworkId: "foreign" as const }
          : { [fault]: true }),
    });
    expect(f.ready.phase).not.toBe("ready");
    expect(startCalls(f)).toHaveLength(starts);
    const op = (await f.storage.get<{ id: string; result_json: string }>(
      "SELECT id,result_json FROM operations WHERE kind='allocation.provision'",
    ))!;
    expect(JSON.parse(op.result_json).firstExecutionFailure).toMatchObject({
      provider: "docker",
      stage: starts ? "container_start" : "container_create",
      category: "configuration_mismatch",
      reasonCode: reason,
      operationId: op.id,
    });
    expect(op.result_json).not.toContain("foreign-network");
    expect(JSON.parse(op.result_json).createEffects.container.state).toBe(
      "observed",
    );
    const app = await buildApp(
      loadConfig({
        DATA_DIR: f.dir,
        HITCHLET_LOGTO_FILE: f.logtoFile,
        LOG_LEVEL: "silent",
        EXECUTION_MODE: "docker",
        HITCHLET_SECRET_KEY_FILE: join(f.dir, "synthetic-unused.key"),
      }),
      { storage: f.storage },
    );
    try {
      const sdk = new HitchletClient("https://controller.test", {
        auth: { kind: "bearer", token: f.adminToken },
        fetch: async (input, init) => {
          const u = new URL(String(input));
          const r = await app.inject({
            method: "GET",
            url: u.pathname + u.search,
            headers: Object.fromEntries(new Headers(init?.headers)),
          });
          return new Response(r.body, {
            status: r.statusCode,
            headers: { "content-type": "application/json" },
          });
        },
      });
      expect(
        (await sdk.admin.management.operations()).find((o) => o.id === op.id),
      ).toMatchObject({
        state: "unknown",
        firstExecutionFailure: { reasonCode: reason },
      });
    } finally {
      await app.close();
    }
    const query = {
      leaseId: f.ready.lease!.id,
      generation: f.ready.lease!.generation,
    };
    await f.tickets.cancel(f.ready.id, f.consumerId, "consumer_cancel", {
      expectedGeneration: query.generation,
    });
    await f.worker.reconcileCleanupLane();
    expect(
      await cleanupProofReader(f).read(f.consumerId, f.ready.id, query),
    ).toMatchObject({
      version: "1.1",
      providerCleanup: "complete",
      outcome: "reclaimed",
    });
    expect(f.transport.deletes).toHaveLength(3);
    expect(f.networkResult).not.toHaveBeenCalled();
  },
);

it("saves stopped system and workspace versions through the SDK, restricts ownership, and returns new cold branches", async () => {
  const f = await fixture(0, "none", true, [], undefined, {
    loseGatewayCreateResponse: false,
    dockerBridge: true,
    checkoutIntegration: true,
  });
  const app = await buildApp(
    loadConfig({
      DATA_DIR: f.dir,
      LOG_LEVEL: "silent",
      EXECUTION_MODE: "docker",
      HITCHLET_LOGTO_FILE: f.logtoFile,
      HITCHLET_SECRET_KEY_FILE: join(f.dir, "test-only-config.key"),
    }),
    { storage: f.storage },
  );
  cleanup.push(() => app.close());
  const clientFor = (token: string) =>
    new HitchletClient("https://controller.invalid", {
      auth: { kind: "bearer", token },
      fetch: async (request, init) => {
        const url = new URL(String(request));
        const response = await app.inject({
          method:
            (init?.method as "GET" | "POST" | "PATCH" | "DELETE") ?? "GET",
          url: url.pathname + url.search,
          headers: Object.fromEntries(new Headers(init?.headers)),
          ...(typeof init?.body === "string" ? { payload: init.body } : {}),
        });
        return new Response(response.body, {
          status: response.statusCode,
          headers: { "content-type": "application/json" },
        });
      },
    });
  const owner = clientFor(f.consumerToken),
    foreign = clientFor(f.adminToken);
  const oldInput = {
    environment: { mode: "requirements", os: "linux" },
    workspace: { mode: "new", versionId: "sha256:" + "c".repeat(64) },
    network: { profileId: f.networkId },
  };
  await expect(owner.tickets.acquire(oldInput as never)).rejects.toBeDefined();
  const first = f.ready.id;
  const binding = (await f.storage.get<{ binding_json: string }>(
    "SELECT binding_json FROM checkout_storage_ticket_bindings WHERE ticket_id=?",
    [first],
  ))!;
  const original = JSON.parse(binding.binding_json);
  expect(
    original.disks.workspaces.map((w: { name: string }) => w.name),
  ).toEqual(["Code", "Result"]);
  const originalVolumes = [...f.transport.volumes.values()];
  const uppers = originalVolumes
    .filter((v) => v.Options?.o?.includes("upperdir="))
    .map((v) => v.Options.o.split("upperdir=")[1].split(",workdir=")[0]);
  expect(uppers).toHaveLength(2);
  await Promise.all(
    uppers.map((upper, i) => writeFile(join(upper, "changed"), "value-" + i)),
  );
  await owner.tickets.end(first, {
    retention: { mode: "checkout" },
    idempotencyKey: "save-original",
  });
  await owner.tickets.end(first, {
    retention: { mode: "checkout" },
    idempotencyKey: "save-original",
  });
  expect((await owner.storage.checkouts.list()).items).toEqual([]);
  f.advance(Math.max(0, Date.now() - f.clock()));
  await f.worker.reconcileCleanupLane();
  expect((await owner.tickets.get(first)).status).toBe("closed");
  const list = await owner.storage.checkouts.list();
  expect(list.items).toHaveLength(1);
  const saved = list.items[0]!;
  expect(saved.workspaces.map((w) => w.name)).toEqual(["Code", "Result"]);
  expect(f.transport.captured).toBe(1);
  await expect(
    foreign.storage.checkouts.get(saved.checkoutId),
  ).rejects.toMatchObject({ code: "not_found" });
  const restore = {
    image: { versionId: f.versionId },
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 128 },
    networkProfileId: f.networkId,
    access: { protocol: "none" },
    checkout: { mode: "checkout", checkoutId: saved.checkoutId },
  } as const;
  await expect(foreign.tickets.acquire(restore)).rejects.toBeDefined();
  const cancelled = await owner.tickets.acquire(restore);
  await owner.tickets.end(cancelled.ticket.id);
  expect((await owner.storage.checkouts.list()).items).toEqual([saved]);
  const resumed = (await owner.tickets.acquire(restore)).ticket;
  const reservation = await f.tickets.reserveNext();
  expect(reservation).toMatchObject({ ticketId: resumed.id });
  await f.worker.reconcile();
  expect((await f.queries.get(f.consumerId, resumed.id))?.phase).toBe("ready");
  const imageReplica = (await f.storage.get<{ location_ref: string }>(
    "SELECT location_ref FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND kind='local'",
    [f.consumerId, saved.systemVersionId],
  ))!;
  expect([...f.transport.containers.values()].map((c) => c.Image)).toEqual([
    imageReplica.location_ref.replace("docker-image:", ""),
  ]);
  const restored = [...f.transport.volumes.values()].filter((v) =>
    v.Options?.o?.includes("upperdir="),
  );
  expect(restored).toHaveLength(2);
  for (const v of restored) {
    const options = v.Options.o as string;
    const firstLower = options.split("lowerdir=")[1]!.split(":")[0]!;
    const originalIndex = original.disks.workspaces.findIndex(
      (w: { slotId: string }) =>
        w.slotId === v.Labels["io.hitchlet.workspace-slot"],
    );
    expect(originalIndex).toBeGreaterThanOrEqual(0);
    expect(await readFile(join(firstLower, "changed"), "utf8")).toBe(
      "value-" + originalIndex,
    );
    const upper = options.split("upperdir=")[1]!.split(",workdir=")[0]!;
    expect(uppers).not.toContain(upper);
    await writeFile(join(upper, "changed"), "new branch");
    expect(await readFile(join(firstLower, "changed"), "utf8")).toBe(
      "value-" + originalIndex,
    );
  }
  await owner.tickets.end(resumed.id, { retention: { mode: "discard" } });
  f.advance(Math.max(0, Date.now() - f.clock()));
  await f.worker.reconcileCleanupLane();
  expect((await owner.tickets.get(resumed.id)).status).toBe("closed");
  expect(f.transport.volumes.size).toBe(0);
  // Checkout disk versions are immutable; discarding a new branch retains its original owner reference.
  expect((await owner.storage.checkouts.list()).items).toEqual([saved]);
  expect(f.transport.containers.size).toBe(0);
  expect(f.transport.networks.size).toBe(0);
  // Current immutable system-only checkout creates no mandatory extra workspace/user disk.
  const systemOnly = (
    await owner.tickets.acquire({
      ...restore,
      checkout: { mode: "new", workspaces: [] },
    })
  ).ticket;
  expect(await f.tickets.reserveNext()).toMatchObject({
    ticketId: systemOnly.id,
  });
  await f.worker.reconcile();
  expect((await f.queries.get(f.consumerId, systemOnly.id))?.phase).toBe(
    "ready",
  );
  expect(f.transport.volumes.size).toBe(0);
  await owner.tickets.end(systemOnly.id, { retention: { mode: "discard" } });
  f.advance(Math.max(0, Date.now() - f.clock()));
  await f.worker.reconcileCleanupLane();
  expect((await owner.tickets.get(systemOnly.id)).status).toBe("closed");
  expect(f.transport.containers.size).toBe(0);
  expect(f.transport.networks.size).toBe(0);
  // Logical release is explicit and independent from verified physical replica reclamation.
  const refs = await owner.storage.references.list({
    resource: { kind: "checkout", checkoutId: saved.checkoutId },
  });
  expect(refs.items).toHaveLength(1);
  await expect(
    owner.storage.references.release(refs.items[0]!.referenceId, {
      idempotencyKey: "release-original",
    }),
  ).resolves.toMatchObject({ state: "completed" });
  await expect(
    owner.storage.checkouts.get(saved.checkoutId),
  ).rejects.toMatchObject({ code: "not_found" });
  expect((await owner.storage.checkouts.list()).items).toEqual([]);
});

it.each([false, true])(
  "limits native routing to the exact authorized unfiltered bridge (group=%s)",
  async (group) => {
    const ingress = vi.fn(async () => "wt0");
    const options = {
      loseGatewayCreateResponse: false,
      bridgeIngress: ingress,
    };
    const enabled = await fixture(
      group ? 3 : 1,
      "none",
      true,
      [],
      group ? groupRecipe : undefined,
      {
        ...options,
        dockerBridge: true,
      },
    );
    expect(enabled.ready.phase).toBe("ready");
    expect([...enabled.transport.networks.values()][0]).toMatchObject({
      Options: { "com.docker.network.bridge.trusted_host_interfaces": "wt0" },
    });
    expect(ingress).toHaveBeenCalledTimes(2);
    const filteredIngress = vi.fn(async () => "wt0");
    const filtered = await fixture(
      group ? 3 : 1,
      "none",
      true,
      [],
      group ? groupRecipe : undefined,
      {
        ...options,
        bridgeIngress: filteredIngress,
      },
    );
    expect(filtered.ready.phase).toBe("ready");
    expect(filteredIngress).not.toHaveBeenCalled();
    expect(
      [...filtered.transport.networks.values()][0]?.Options,
    ).not.toHaveProperty("com.docker.network.bridge.trusted_host_interfaces");
  },
);
it.each(
  ["ignored", "changed", "invalid"].flatMap((fault) =>
    [false, true].map((group) => ({ group, fault })),
  ),
)(
  "does not start with $fault bridge authority (group=$group)",
  async ({ fault, group }) => {
    let turn = 0;
    const f = await fixture(
      group ? 3 : 1,
      "none",
      false,
      [],
      group ? groupRecipe : undefined,
      {
        loseGatewayCreateResponse: false,
        dockerBridge: true,
        ignoreIngress: fault === "ignored",
        bridgeIngress: async () =>
          fault === "invalid" ? "wt0:eth0" : ++turn === 1 ? "wt0" : "wt1",
      },
    );
    expect(f.ready.phase).not.toBe("ready");
    expect(
      f.transport.fetcher.mock.calls.some(([input]) =>
        new URL(String(input)).pathname.endsWith("/start"),
      ),
    ).toBe(false);
  },
);

it("never starts a filtered group when the project lacks an isolated endpoint", async () => {
  const enroll = vi.fn(async () => "unreachable");
  const f = await fixture(3, "none", true, [], groupRecipe, {
    loseGatewayCreateResponse: false,
    projectEndpoint: {
      origin: "https://192.0.2.1",
      image: groupRecipe.gateway.artifactRef,
      hostname: "test",
      launcher: new Uint8Array(),
      enroll,
      confirm: async () => {},
    },
  });
  expect(f.ready.phase).not.toBe("ready");
  expect(startCalls(f)).toHaveLength(0);
  expect(f.transport.networks.size).toBe(0);
  expect(enroll).not.toHaveBeenCalled();
  await f.worker.reconcileCleanupLane();
  expect(await f.queries.get(f.consumerId, f.ready.id)).toMatchObject({
    phase: "released",
    terminalReason: "provision_failed",
  });
  expect(
    await f.storage.get(
      "SELECT c.state FROM capacity_claims c JOIN allocations a ON a.id=c.allocation_id WHERE a.ticket_id=?",
      [f.ready.id],
    ),
  ).toEqual({ state: "released" });
});
