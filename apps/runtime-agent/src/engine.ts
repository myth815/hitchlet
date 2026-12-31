import { connect } from "node:net";
import { DockerSocketTransport } from "@hitchlet/provider-docker";
import {
  assertProjectMode,
  assertProjectAbsent,
  revokeProject,
} from "./project-revoke.js";
import {
  FixedCommandFailureError,
  isFixedCommandTimeout,
  runFixedCommand,
} from "./command-exec.js";
import { isIPv4 } from "node:net";
import { access, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  runtimeContainerWorkloadSchema,
  type RuntimeContainerWorkload,
  type RuntimeNetworkPlan,
} from "@hitchlet/contracts/internal";

const LABEL = "io.hitchlet";
type Json = Record<string, any>;

export type EnginePreflightErrorCode = "DOCKER_ENGINE_INFO_UNVERIFIABLE";

export type DockerMode = "rootless" | "rootful" | "unknown";

export class EnginePreflightError extends Error {
  constructor(
    readonly code: EnginePreflightErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EnginePreflightError";
  }
}

export type EngineConfig = Readonly<{
  dockerHost: string;
  nativeEngineId: string;
  /** Host /proc/sys/net/ipv6/conf, or a dedicated bind-mounted equivalent. */
  ipv6SysctlRoot: string;
}>;

/** The enrolled Runtime cannot see the Linux daemon that owns this socket. */
export class SystemProfileLocationError extends Error {
  public constructor() {
    super("Profile sampling requires the Linux environment that owns dockerd");
    this.name = "SystemProfileLocationError";
  }
}

/** Talks only to the configured local daemon through fixed Docker subcommands; never invokes a shell. */
export class LocalEngine {
  /** Fixed diagnostic only; actual Engine and firewall checks determine eligibility. */
  mode: DockerMode = "unknown";

  constructor(private readonly config: EngineConfig) {
    if (!config.dockerHost.startsWith("unix://"))
      throw new Error("Runtime Agent requires a local Unix Docker socket");
  }

  checkoutTransport(): DockerSocketTransport {
    return new DockerSocketTransport(async (use, signal) => {
      const socket = connect(this.config.dockerHost.slice("unix://".length));
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("connect", resolve);
          socket.once("error", reject);
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
        signal.throwIfAborted();
        await use(socket);
      } finally {
        socket.destroy();
      }
    });
  }

  private async docker(
    args: readonly string[],
    timeoutMs?: number,
  ): Promise<string> {
    const { DOCKER_CONTEXT: inheritedContext, ...environment } = process.env;
    void inheritedContext;
    const { stdout } = await runFixedCommand(
      "docker",
      ["--host", this.config.dockerHost, ...args],
      {
        env: { ...environment, DOCKER_HOST: this.config.dockerHost },
        ...(timeoutMs === undefined
          ? {}
          : { timeoutMs, captureStdoutOnTimeout: true }),
      },
    );
    return stdout.trim();
  }

  private async assertEngineIdentity(): Promise<Json> {
    const info = await this.engineInfo();
    if (info.ID !== this.config.nativeEngineId)
      throw new Error("Native Engine identity mismatch");
    return info;
  }

  async assertEngine(requireFilteredNetwork = false): Promise<string> {
    const info = await this.assertEngineIdentity();
    const id = typeof info.ID === "string" ? info.ID : "";
    if (!id || id !== this.config.nativeEngineId)
      throw new Error("Native Engine identity mismatch");
    this.mode = parseDockerSecurityOptions(info.SecurityOptions);
    if (requireFilteredNetwork) {
      const backend = parseFirewallBackend(
        JSON.stringify(info.FirewallBackend),
      );
      if (backend.driver !== "iptables")
        throw new Error("Docker iptables firewall backend is required");
    }
    return id;
  }

  private async engineInfo(): Promise<Json> {
    let info: unknown;
    try {
      info = JSON.parse(await this.docker(["info", "--format", "{{json .}}"]));
    } catch (error) {
      if (isFixedCommandTimeout(error)) throw error;
      throw new EnginePreflightError(
        "DOCKER_ENGINE_INFO_UNVERIFIABLE",
        "Cannot verify Docker Engine info",
      );
    }
    if (!info || typeof info !== "object" || Array.isArray(info))
      throw new EnginePreflightError(
        "DOCKER_ENGINE_INFO_UNVERIFIABLE",
        "Cannot verify Docker Engine info",
      );
    return info as Json;
  }

  async workspaceVolume(name: string) {
    if (!/^hitchlet-[a-z0-9-]+$/u.test(name))
      throw new Error("Invalid workspace volume name");
    const volumes = (
      await this.docker([
        "volume",
        "ls",
        "--filter",
        "name=" + name,
        "--format",
        "{{.Name}}",
      ])
    ).split("\n");
    if (!volumes.includes(name)) return undefined;
    const parsed: unknown = JSON.parse(
      await this.docker(["volume", "inspect", name]),
    );
    if (!Array.isArray(parsed) || parsed.length !== 1)
      throw new Error("Incomplete Docker volume proof");
    const volume = parsed[0] as Json;
    if (volume.Name !== name || typeof volume.Driver !== "string")
      throw new Error("Different Docker workspace volume");
    return {
      name,
      driver: volume.Driver,
      labels: (volume.Labels ?? {}) as Json,
      options: (volume.Options ?? {}) as Json,
      mountpoint:
        typeof volume.Mountpoint === "string" ? volume.Mountpoint : undefined,
    };
  }

  async ownedInventory(installationId: string) {
    if (!/^[a-zA-Z0-9-]+$/.test(installationId))
      throw new Error("Invalid installation identity");
    const result = [];
    for (const kind of ["container", "network", "volume"] as const) {
      const args =
        kind === "container" ? ["container", "ls", "--all"] : [kind, "ls"];
      const raw = await this.docker([
        ...args,
        "--filter",
        `label=io.hitchlet.installation=${installationId}`,
        "--format",
        kind === "volume" ? "{{.Name}}" : "{{.ID}}",
      ]);
      for (const id of raw.split("\n").filter(Boolean)) {
        if (!/^[a-zA-Z0-9_.-]+$/.test(id))
          throw new Error("Invalid inventory identity");
        const objects = JSON.parse(
          await this.docker([kind, "inspect", id]),
        ) as Json[];
        if (objects.length !== 1) throw new Error("Incomplete inventory");
        const object = objects[0]!,
          labels = kind === "container" ? object.Config?.Labels : object.Labels;
        if (!labels || labels["io.hitchlet.installation"] !== installationId)
          throw new Error("Inventory ownership changed");
        result.push({
          kind,
          id: String(object.Id ?? object.Name),
          allocationId: String(labels["io.hitchlet.allocation"] ?? ""),
          generation: String(labels["io.hitchlet.generation"] ?? ""),
          operationId: String(labels["io.hitchlet.operation"] ?? ""),
          contractHash: String(labels["io.hitchlet.contract"] ?? ""),
        });
      }
    }
    return result;
  }

  async imageStoreRoot(): Promise<string> {
    await this.assertEngine();
    const root = await this.docker(["info", "--format", "{{.DockerRootDir}}"]);
    if (!root.startsWith("/") || root.includes("\0"))
      throw new Error("Invalid Docker image store root");
    return root;
  }

  async consumerContainer(containerId: string): Promise<unknown> {
    if (!/^[a-f0-9]{64}$/u.test(containerId))
      throw new Error("Invalid container identity");
    await this.assertEngineIdentity();
    const format =
      '{"id":{{json .Id}},"running":{{json .State.Running}},"labels":{{json .Config.Labels}},"networks":{{json .NetworkSettings.Networks}}}';
    return JSON.parse(
      await this.docker([
        "container",
        "inspect",
        "--format",
        format,
        containerId,
      ]),
    );
  }

  /**
   * Reads only the name, lifecycle, ownership and mount facts for a known Docker ID.
   * @param containerId - Full Engine container ID, never a mutable name.
   * @returns The selected container and current live process identity.
   */
  async inspectToolPackContainer(containerId: string): Promise<unknown> {
    if (!/^[a-f0-9]{64}$/u.test(containerId))
      throw new Error("Invalid tool-pack container identity");
    await this.assertEngineIdentity();
    const format =
      '{"id":{{json .Id}},"pid":{{json .State.Pid}},"running":{{json .State.Running}},"startedAt":{{json .State.StartedAt}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}';
    return JSON.parse(
      await this.docker([
        "container",
        "inspect",
        "--format",
        format,
        containerId,
      ]),
    );
  }

  async probeTool(
    containerId: string,
    program: string,
    args: readonly string[],
  ): Promise<void> {
    const stagedProbe =
      /^\/opt\/hitchlet-tools\/\.hitchlet\/bin\/\.probe-[a-f0-9-]{36}$/u;
    if (
      !/^[a-f0-9]{64}$/u.test(containerId) ||
      (!stagedProbe.test(program) &&
        !/^\/opt\/hitchlet-tools\/[a-z][a-z0-9-]*(?:@[A-Za-z0-9._-]+)?\/bin\/[a-zA-Z0-9][a-zA-Z0-9._+-]*$/u.test(
          program,
        ))
    )
      throw new Error("Invalid tool execution probe");
    await this.assertEngineIdentity();
    await this.docker(["container", "exec", containerId, program, ...args]);
  }

  /** Reads a single host or daemon sample from the Runtime's native mount namespace. */
  public async readSystemProfile(
    program: string,
    scope: "host" | "engine",
  ): Promise<string> {
    if (process.platform !== "linux") throw new SystemProfileLocationError();
    await this.assertEngineIdentity();
    const socket = this.config.dockerHost.slice("unix://".length);
    const command = scope === "host" ? "--host-once" : "--dockerd-once";
    try {
      const result = await runFixedCommand(program, [command, socket], {
        timeoutMs: 3_000,
        maxBuffer: 8192,
      });
      return result.stdout;
    } catch (error) {
      if (error instanceof FixedCommandFailureError && error.exitCode === 78)
        throw new SystemProfileLocationError();
      throw error;
    }
  }

  /**
   * Resolves all Engine containers for one allocation generation before host unmount.
   * @param allocationId - Original Hitchlet allocation.
   * @param generation - Exact generation the Controller has finished returning.
   * @returns Full Docker IDs, including stopped members.
   */
  async toolPackAllocationContainers(
    allocationId: string,
    generation: number,
  ): Promise<readonly string[]> {
    await this.assertEngineIdentity();
    const result: string = await this.docker([
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--format",
      "{{.ID}}",
      "--filter",
      `label=io.hitchlet.allocation=${allocationId}`,
      "--filter",
      `label=io.hitchlet.generation=${generation}`,
    ]);
    const ids: string[] = result.split("\n").filter(Boolean);
    if (ids.some((id: string): boolean => !/^[a-f0-9]{64}$/u.test(id)))
      throw new Error(
        "Docker did not identify all containers for tool root cleanup",
      );
    return ids;
  }

  /** All containers, including foreign work. Fixed projection never reads container Env/argv. */
  async backgroundContainerIdentity(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw Error("Invalid background container ID");
    await this.assertEngineIdentity();
    const raw = await this.docker([
      "container",
      "inspect",
      "--format",
      '{"id":{{json .Id}},"imageId":{{json .Image}},"pid":{{json .State.Pid}}}',
      id,
    ]);
    const value = JSON.parse(raw);
    if (
      value.id !== id ||
      !/^sha256:[a-f0-9]{64}$/.test(value.imageId) ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0
    )
      throw Error("Background container identity changed");
    await this.assertEngineIdentity();
    return { id, imageId: value.imageId as string, pid: value.pid as number };
  }

  /** Read only the approved management container's port/exec identities; never its env or secrets. */
  async backgroundContainerManagement(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw Error("Invalid management container ID");
    await this.assertEngineIdentity();
    const raw = await this.docker([
      "container",
      "inspect",
      "--format",
      '{"id":{{json .Id}},"imageId":{{json .Image}},"pid":{{json .State.Pid}},"execIds":{{json .ExecIDs}},"ports":{{json .NetworkSettings.Ports}},"networks":{{json .NetworkSettings.Networks}}}',
      id,
    ]);
    const value = JSON.parse(raw);
    if (
      value.id !== id ||
      !/^sha256:[a-f0-9]{64}$/.test(value.imageId) ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0 ||
      (value.execIds !== null &&
        (!Array.isArray(value.execIds) ||
          value.execIds.length > 128 ||
          value.execIds.some(
            (x: unknown) => typeof x !== "string" || !/^[a-f0-9]{64}$/.test(x),
          )))
    )
      throw Error("Management container details changed");
    await this.assertEngineIdentity();
    return value as {
      id: string;
      imageId: string;
      pid: number;
      execIds: string[] | null;
      ports: Record<string, { HostIp: string; HostPort: string }[] | null>;
      networks: Record<
        string,
        { IPAddress?: string; GlobalIPv6Address?: string }
      >;
    };
  }

  async workloadInventory(): Promise<{
    complete: boolean;
    containers: RuntimeContainerWorkload[];
  }> {
    await this.assertEngineIdentity();
    const list = () =>
      this.docker([
        "container",
        "ls",
        "--all",
        "--no-trunc",
        "--format",
        "{{.ID}} {{.State}}",
      ]);
    const before = await list();
    const ids = before
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ")[0]!);
    if (ids.length > 1024 || ids.some((id) => !/^[a-f0-9]{64}$/.test(id)))
      throw Error("Container workload inventory invalid");
    const format =
      '{"id":{{json .Id}},"running":{{json .State.Running}},"paused":{{json .State.Paused}},"installationId":{{json (index .Config.Labels "io.hitchlet.installation")}},"runtimeIdentityId":{{json (index .Config.Labels "io.hitchlet.runtime")}},"allocationId":{{json (index .Config.Labels "io.hitchlet.allocation")}},"generation":{{json (index .Config.Labels "io.hitchlet.generation")}}}';
    const rows: RuntimeContainerWorkload[] = [];
    if (ids.length) {
      const raw = await this.docker([
        "container",
        "inspect",
        "--format",
        format,
        ...ids,
      ]);
      for (const line of raw.split("\n").filter(Boolean)) {
        const value = JSON.parse(line);
        for (const key of [
          "installationId",
          "runtimeIdentityId",
          "allocationId",
        ])
          if (value[key] === "") value[key] = null;
        value.generation =
          typeof value.generation === "string" &&
          /^[1-9]\d*$/.test(value.generation)
            ? Number(value.generation)
            : null;
        rows.push(runtimeContainerWorkloadSchema.parse(value));
      }
    }
    if (
      rows.length !== ids.length ||
      new Set(rows.map((c) => c.id)).size !== ids.length ||
      rows.some((c) => !ids.includes(c.id))
    )
      throw Error("Container workload identity changed");
    const after = await list();
    await this.assertEngineIdentity();
    return {
      complete:
        before.split("\n").sort().join("\n") ===
        after.split("\n").sort().join("\n"),
      containers: rows,
    };
  }

  private async firewallBackend(): Promise<{
    driver: string;
    userlandProxy: boolean;
  }> {
    const raw = await this.docker([
      "info",
      "--format",
      "{{json .FirewallBackend}}",
    ]);
    return parseFirewallBackend(raw);
  }

  async inspectAllocation(
    plan: RuntimeNetworkPlan,
    options: {
      enforceIPv6?: boolean;
      enforceBridgeNetfilter?: boolean;
      prestartRevoke?: boolean;
    } = {},
  ): Promise<{
    bridge: string;
    gateway: string;
    subnet: string;
    containers: readonly Json[];
    prestartRevoke?: true;
  }> {
    await this.assertEngine(true);
    if (plan.nativeEngineId !== this.config.nativeEngineId)
      throw new Error("Plan targets another Engine");
    const networks = JSON.parse(
      await this.docker(["network", "inspect", plan.networkId]),
    ) as Json[];
    if (networks.length !== 1)
      throw new Error("Docker network query incomplete");
    const network = networks[0]!;
    const labels = network.Labels ?? {};
    this.assertLabels(labels, plan);
    assertProjectMode(plan, labels);
    if (
      network.Id !== plan.networkId ||
      network.Name !== plan.networkName ||
      (plan.isolatedWorkloadId && network.Internal !== true) ||
      network.Driver !== "bridge"
    )
      throw new Error("Allocation network identity mismatch");
    if (network.EnableIPv6 !== false)
      throw new Error("Allocation Docker network IPv6 is not disabled");
    const config = (network.IPAM?.Config ?? []).find(
      (item: Json) => item.Subnet === plan.networkSubnet,
    );
    if (!config)
      throw new Error("Allocation subnet does not match Docker network");
    const bridge =
      network.Options?.["com.docker.network.bridge.name"] ??
      `br-${String(network.Id).slice(0, 12)}`;
    if (!/^[a-zA-Z0-9_.-]{1,15}$/.test(bridge))
      throw new Error("Invalid Docker bridge interface name");
    await access(`/sys/class/net/${bridge}/bridge`);
    const gateway = config.Gateway;
    if (
      typeof gateway !== "string" ||
      gateway !== plan.bridgeGateway ||
      bridge !== plan.bridgeInterface
    )
      throw new Error(
        "Bridge details do not match locally inspected Docker Engine values",
      );
    if ((await this.firewallBackend()).userlandProxy !== plan.userlandProxy)
      throw new Error(
        "Docker userland-proxy mode differs from the frozen network plan",
      );
    const containers: Json[] = [];
    for (const id of plan.containerIds) {
      const inspected = JSON.parse(
        await this.docker(["container", "inspect", id]),
      ) as Json[];
      if (inspected.length !== 1) throw new Error("Container query incomplete");
      const container = inspected[0]!;
      this.assertLabels(container.Config?.Labels ?? {}, plan);
      assertProjectMode(plan, container.Config.Labels);
      if (plan.isolatedProject) {
        const role = plan.isolatedWorkloadId
          ? id === plan.isolatedWorkloadId
            ? "workload"
            : "gateway"
          : undefined;
        const name =
          "/" + plan.networkName + (role === "gateway" ? "-gateway" : "");
        if (
          container.Id !== id ||
          container.Name !== name ||
          container.Config.Labels["io.hitchlet.member"] !== role
        )
          throw Error("Isolated workload identity mismatch");
      }
      if (container.HostConfig?.NetworkMode !== plan.networkName)
        throw new Error("Container network mode does not match its allocation");
      if (
        container.HostConfig?.Sysctls?.["net.ipv6.conf.all.disable_ipv6"] !==
          "1" ||
        container.HostConfig?.Sysctls?.[
          "net.ipv6.conf.default.disable_ipv6"
        ] !== "1"
      )
        throw new Error("Container IPv6 must be disabled before start");
      const attachments = Object.values(
        container.NetworkSettings?.Networks ?? {},
      ) as Json[];
      for (const link of plan.memberLinks ?? []) {
        const expected =
          link.fromContainerId === id
            ? link.fromIpv4
            : link.toContainerId === id
              ? link.toIpv4
              : undefined;
        if (!expected) continue;
        const endpoint = (container.NetworkSettings?.Networks ?? {})[
          plan.networkName
        ];
        const actual = runningIp(container, endpoint);
        if (actual !== expected || !ipv4InSubnet(expected, plan.networkSubnet))
          throw new Error(
            "Member link address differs from local Engine allocation facts",
          );
      }
      const running = container.State?.Running === true;
      if (
        running &&
        (attachments.length !== 1 ||
          attachments[0]?.NetworkID !== plan.networkId)
      )
        throw new Error(
          "Container must be attached only to its allocation network",
        );
      if (
        !running &&
        attachments.some(
          (item) => item.NetworkID && item.NetworkID !== plan.networkId,
        )
      )
        throw new Error(
          "Stopped container has a conflicting network attachment",
        );
      if (container.HostConfig?.NetworkMode === "host")
        throw new Error("Host network mode is forbidden");
      if (container.HostConfig?.Privileged)
        throw new Error("Privileged containers are forbidden");
      containers.push(container);
    }
    if (options.enforceIPv6)
      await disableAndVerifyBridgeIPv6(this.config.ipv6SysctlRoot, bridge);
    else await verifyBridgeIPv6Disabled(this.config.ipv6SysctlRoot, bridge);
    try {
      await requireBridgeNetfilterModule();
    } catch (error) {
      if (!options.prestartRevoke || !(error instanceof BridgeModuleAbsent))
        throw error;
      await this.assertUnstartedBridge(plan, network, containers);
      this.assertPublishedPorts(plan, containers);
      return {
        bridge,
        gateway,
        subnet: plan.networkSubnet,
        containers,
        prestartRevoke: true,
      };
    }
    if (options.enforceBridgeNetfilter)
      await enableAndVerifyBridgeNetfilter(bridge);
    else await verifyBridgeNetfilter(bridge);
    await verifyBridgeNetfilterSysfs(bridge);
    this.assertPublishedPorts(plan, containers);
    return { bridge, gateway, subnet: plan.networkSubnet, containers };
  }

  /** Only a verified empty, never-started bridge can lack a forwarding hook during revoke. */
  private async assertUnstartedBridge(
    plan: RuntimeNetworkPlan,
    network: Json,
    containers: readonly Json[],
  ): Promise<void> {
    const endpoints = network.Containers;
    if (
      !endpoints ||
      typeof endpoints !== "object" ||
      Array.isArray(endpoints) ||
      Object.keys(endpoints).length ||
      containers.length > 1 ||
      plan.memberLinks
    )
      throw new Error("Cannot verify an empty pre-start bridge");
    for (const c of containers) {
      const state = c.State;
      const attachments = c.NetworkSettings?.Networks;
      const link = attachments?.[plan.networkName];
      if (
        c.Id !== plan.containerIds[0] ||
        state?.Status !== "created" ||
        state.Running !== false ||
        state.Pid !== 0 ||
        state.StartedAt !== "0001-01-01T00:00:00Z" ||
        c.RestartCount !== 0 ||
        c.HostConfig?.RestartPolicy?.Name !== "no" ||
        !link ||
        Object.keys(attachments).length !== 1 ||
        link.EndpointID !== "" ||
        link.IPAddress !== "" ||
        link.GlobalIPv6Address !== "" ||
        c.NetworkSettings.SandboxID !== ""
      )
        throw new Error("Cannot verify a never-started Docker container");
    }
    const filter = "label=" + LABEL + ".allocation=" + plan.allocationId;
    const ids = await this.docker([
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      filter,
    ]);
    const networks = await this.docker([
      "network",
      "ls",
      "-q",
      "--no-trunc",
      "--filter",
      filter,
    ]);
    if (ids !== plan.containerIds.join("\n") || networks !== plan.networkId)
      throw new Error("Pre-start Docker allocation inventory changed");
  }

  async assertIsolatedProjectAbsent(
    plan: RuntimeNetworkPlan,
    workloadId?: string,
    peerId?: string,
  ) {
    await this.assertEngineIdentity();
    if (
      plan.nativeEngineId !== this.config.nativeEngineId ||
      !plan.isolatedProject
    )
      throw Error("Invalid project Engine identity");
    await assertProjectAbsent(
      (args) => this.docker(args),
      plan,
      workloadId,
      peerId ? [peerId] : [],
    );
    await this.assertEngineIdentity();
  }

  async revokeIsolatedProject(
    plan: RuntimeNetworkPlan,
    workloadId: string | undefined,
    peerId: string | undefined,
    rememberPeer: (id: string) => Promise<void>,
  ) {
    await this.assertEngineIdentity();
    if (
      plan.nativeEngineId !== this.config.nativeEngineId ||
      !plan.isolatedProject
    )
      throw Error("Invalid project Engine identity");
    const docker = (args: readonly string[]) => this.docker(args);
    const cid = plan.isolatedWorkloadId
      ? plan.containerIds.find((id) => id === plan.isolatedWorkloadId)
      : plan.containerIds[0];
    if (!cid) {
      if (!workloadId)
        return this.assertIsolatedProjectAbsent(plan, undefined, peerId);
      // The original workload was externally deleted. Recheck its bridge
      // binding before acting on the identity carried by this generation.
      const networks = JSON.parse(
        await docker(["network", "inspect", plan.networkId]),
      );
      if (
        !Array.isArray(networks) ||
        networks.length !== 1 ||
        networks[0].Id !== plan.networkId ||
        networks[0].Name !== plan.networkName ||
        networks[0].Driver !== "bridge"
      )
        throw Error("Isolated network identity mismatch");
      this.assertLabels(networks[0].Labels, plan);
      assertProjectMode(plan, networks[0].Labels);
      await revokeProject(docker, plan, workloadId, peerId, rememberPeer);
    } else {
      if (cid !== workloadId || !/^[a-f0-9]{64}$/.test(cid))
        throw Error("Invalid project workload ID");
      // Independent of bridge sysctl and firewall availability.
      const c = JSON.parse(
        await this.docker([
          "container",
          "inspect",
          "--format",
          '{"id":{{json .Id}},"name":{{json .Name}},"labels":{{json .Config.Labels}},"network":{{json .HostConfig.NetworkMode}}}',
          cid,
        ]),
      );
      this.assertLabels(c.labels, plan);
      assertProjectMode(plan, c.labels);
      if (
        c.id !== cid ||
        c.name !== "/" + plan.networkName ||
        (plan.isolatedWorkloadId &&
          c.labels["io.hitchlet.member"] !== "workload") ||
        c.network !== plan.networkName
      )
        throw Error("Isolated workload identity mismatch");
      await revokeProject(docker, plan, cid, peerId, rememberPeer);
    }
    await this.assertEngineIdentity();
  }

  async assertAllocationAbsent(plan: RuntimeNetworkPlan): Promise<void> {
    await this.assertEngine(true);
    const allocationFilter = `label=${LABEL}.allocation=${plan.allocationId}`;
    const [containerIds, networkIds] = await Promise.all([
      this.docker(["ps", "-aq", "--filter", allocationFilter]),
      this.docker(["network", "ls", "-q", "--filter", allocationFilter]),
    ]);
    if (containerIds || networkIds)
      throw new Error(
        "Allocation resources are still present on the verified Engine",
      );
  }

  private assertLabels(labels: Json, plan: RuntimeNetworkPlan): void {
    if (
      labels[`${LABEL}.installation`] !== plan.installationId ||
      labels[`${LABEL}.runtime`] !== plan.runtimeIdentityId ||
      labels[`${LABEL}.allocation`] !== plan.allocationId ||
      labels[`${LABEL}.generation`] !== String(plan.generation)
    ) {
      throw new Error("Docker object ownership labels do not match the plan");
    }
  }

  private assertPublishedPorts(
    plan: RuntimeNetworkPlan,
    containers: readonly Json[],
  ): void {
    const configured: string[] = [];
    const resolved: string[] = [];
    for (const container of containers) {
      const id = container.Id;
      for (const [key, bindings] of Object.entries(
        container.HostConfig?.PortBindings ?? {},
      ) as [string, any][]) {
        for (const binding of bindings ?? []) {
          const [containerPort, protocol] = key.split("/");
          configured.push(
            `${id}|${protocol}|${binding.HostIp || "0.0.0.0"}|${binding.HostPort}|${containerPort}`,
          );
        }
      }
      if (container.State?.Running) {
        for (const [key, bindings] of Object.entries(
          container.NetworkSettings?.Ports ?? {},
        ) as [string, any][]) {
          for (const binding of bindings ?? []) {
            const [containerPort, protocol] = key.split("/");
            resolved.push(
              `${id}|${protocol}|${binding.HostIp || "0.0.0.0"}|${binding.HostPort}|${containerPort}`,
            );
          }
        }
      }
    }
    const expected = plan.publishedPorts.map(
      (port) =>
        `${port.containerId}|${port.protocol}|${port.hostAddress}|${port.hostPort}|${port.containerPort}`,
    );
    if (expected.some((entry) => !isIPv4(entry.split("|")[2]!)))
      throw new Error("IPv6 or non-IP published host bindings are unsupported");
    if (
      configured.sort().join("\n") !== expected.sort().join("\n") ||
      (containers.some((container) => container.State?.Running) &&
        resolved.sort().join("\n") !== expected.sort().join("\n"))
    )
      throw new Error(
        "Published port bindings are missing, dynamic, or not fully described",
      );
  }
}

function runningIp(container: Json, endpoint: Json | undefined): unknown {
  return container.State?.Running === true
    ? endpoint?.IPAddress
    : endpoint?.IPAMConfig?.IPv4Address;
}
function ipv4InSubnet(ip: string, subnet: string): boolean {
  const [base, prefix] = subnet.split("/");
  if (!isIPv4(ip) || !base || !isIPv4(base) || prefix === undefined)
    return false;
  const number = (value: string) =>
    value.split(".").reduce((n, part) => (n * 256 + Number(part)) >>> 0, 0);
  const bits = Number(prefix),
    mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (number(ip) & mask) === (number(base) & mask);
}

/** Disable only this verified Docker bridge, then require a successful sysctl readback. */
export async function disableAndVerifyBridgeIPv6(
  sysctlRoot: string,
  bridge: string,
): Promise<void> {
  const sysctlFile = bridgeSysctlPath(sysctlRoot, bridge);
  const before = (await readFile(sysctlFile, "utf8")).trim();
  if (before !== "1") await writeFile(sysctlFile, "1\n", "utf8");
  await verifyBridgeIPv6Disabled(sysctlRoot, bridge);
}

export async function verifyBridgeIPv6Disabled(
  sysctlRoot: string,
  bridge: string,
): Promise<void> {
  const value = await readFile(bridgeSysctlPath(sysctlRoot, bridge), "utf8");
  if (value.trim() !== "1")
    throw new Error("IPv6 remains enabled on the allocation bridge");
}

function bridgeSysctlPath(sysctlRoot: string, bridge: string): string {
  if (!/^[a-zA-Z0-9_.-]{1,15}$/.test(bridge))
    throw new Error("Invalid Docker bridge interface name");
  return join(sysctlRoot, bridge, "disable_ipv6");
}

export type IpCommand = (args: readonly string[]) => Promise<string>;

export async function enableAndVerifyBridgeNetfilter(
  bridge: string,
  runIp: IpCommand = async (args) => {
    const { stdout } = await runFixedCommand("ip", args, {
      maxBuffer: 1024 * 1024,
    });
    return stdout.trim();
  },
): Promise<void> {
  assertBridgeName(bridge);
  if (!(await bridgeNetfilterEnabled(bridge, runIp)))
    await runIp([
      "link",
      "set",
      "dev",
      bridge,
      "type",
      "bridge",
      "nf_call_iptables",
      "1",
    ]);
  if (!(await bridgeNetfilterEnabled(bridge, runIp)))
    throw new Error("Allocation bridge iptables hooks are not enabled");
}

export async function verifyBridgeNetfilter(
  bridge: string,
  runIp: IpCommand = async (args) => {
    const { stdout } = await runFixedCommand("ip", args, {
      maxBuffer: 1024 * 1024,
    });
    return stdout.trim();
  },
): Promise<void> {
  assertBridgeName(bridge);
  if (!(await bridgeNetfilterEnabled(bridge, runIp)))
    throw new Error("Allocation bridge iptables hooks are not enabled");
}

async function bridgeNetfilterEnabled(
  bridge: string,
  runIp: IpCommand,
): Promise<boolean> {
  const raw = await runIp(["-j", "-d", "link", "show", "dev", bridge]);
  return parseBridgeNetfilter(raw, bridge);
}

export function parseBridgeNetfilter(raw: string, bridge: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Cannot verify allocation bridge iptables hooks");
  }
  if (!Array.isArray(value) || value.length !== 1)
    throw new Error("Cannot verify allocation bridge iptables hooks");
  const link = value[0] as Json | undefined;
  const info = link?.linkinfo;
  const enabled = info?.info_data?.nf_call_iptables;
  if (
    link?.ifname !== bridge ||
    info?.info_kind !== "bridge" ||
    (enabled !== 0 && enabled !== 1)
  )
    throw new Error("Cannot verify allocation bridge iptables hooks");
  return enabled === 1;
}

function assertBridgeName(bridge: string): void {
  if (!/^[a-zA-Z0-9_.-]{1,15}$/.test(bridge))
    throw new Error("Invalid Docker bridge interface name");
}

class BridgeModuleAbsent extends Error {}

export async function requireBridgeNetfilterModule(
  moduleRoot = "/sys/module",
): Promise<void> {
  try {
    await access(join(moduleRoot, "br_netfilter"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // An inaccessible or missing sysfs mount is not evidence of absence.
      const modules = await readdir(moduleRoot).catch(() => null);
      if (modules && !modules.includes("br_netfilter"))
        throw new BridgeModuleAbsent("Linux br_netfilter module is not loaded");
    }
    throw new Error("Cannot verify Linux br_netfilter module");
  }
}

export async function verifyBridgeNetfilterSysfs(
  bridge: string,
  sysfsRoot = "/sys/class/net",
): Promise<void> {
  assertBridgeName(bridge);
  const path = join(sysfsRoot, bridge, "bridge", "nf_call_iptables");
  const value = await readFile(path, "utf8");
  if (value.trim() !== "1")
    throw new Error("Allocation bridge iptables hooks are not enabled");
}

/** Docker 29 serializes FirewallBackend.Info as [[key, value], ...]. */
export function parseFirewallBackend(raw: string): {
  driver: string;
  userlandProxy: boolean;
} {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Cannot verify Docker firewall capabilities");
  }
  if (!value || typeof value !== "object")
    throw new Error("Cannot verify Docker firewall capabilities");
  const backend = value as Json;
  if (typeof backend.Driver !== "string" || !Array.isArray(backend.Info))
    throw new Error("Cannot verify Docker firewall capabilities");
  const entries = new Map<string, string>();
  for (const entry of backend.Info) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "string" ||
      entries.has(entry[0])
    )
      throw new Error("Cannot verify Docker firewall capabilities");
    entries.set(entry[0], entry[1]);
  }
  const userlandProxy = entries.get("EnableUserlandProxy");
  if (userlandProxy !== "true" && userlandProxy !== "false")
    throw new Error("Cannot verify Docker userland-proxy mode");
  return { driver: backend.Driver, userlandProxy: userlandProxy === "true" };
}

/** SecurityOptions supplies a fixed mode diagnostic, never a capability gate. */
export function parseDockerSecurityOptions(value: unknown): DockerMode {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some(
      (entry) =>
        typeof entry !== "string" || !/^name=[^,\s]+(?:,.+)?$/.test(entry),
    )
  ) {
    return "unknown";
  }
  return value.some((entry) => entry.split(",")[0] === "name=rootless")
    ? "rootless"
    : "rootful";
}
