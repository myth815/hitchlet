// @vitest-environment jsdom
import {
  EnvironmentAvailability,
  EnvironmentPhase,
  EnvironmentReturnProgress,
  ResourceNodeState,
  HitchletClient,
  type EnvironmentView,
} from "@hitchlet/sdk";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TopologyWorkspace } from "./Environments.js";
import { ManagementConsole } from "./ManagementConsole.js";
import { MachineEnginesPanel } from "./MachineEnginesPanel.js";
import { ResourceTopologyCanvas } from "./ResourceTopologyCanvas.js";
import {
  isInVmTree,
  resourceTopology,
  type TreeEntry,
} from "./resource-topology-model.js";
import { workspaceRoute } from "./workspace-route.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Machine = Awaited<ReturnType<HitchletClient["admin"]["machines"]>>[number];
const roots: Root[] = [];
const resources = { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 256 };
const machineId = "a1d486bf-4432-490b-94d8-e38b4fd1658c";
const runtimeId = "9b2a1289-ddb9-4ec3-8e64-1c7d9d7b72dc";
const childPoolId = "b0fc0456-67f5-476e-9003-62b8a9292b0b";
const tenantA = "c497b3c3-70ec-4a7a-83df-ce799a63c432";
const tenantB = "db1b3529-6e60-4fb9-8145-373b5bc10b5a";

/** Builds one typed dependency row with a link to its authoritative parent. */
function resource(
  kind: TreeEntry["kind"],
  id: string,
  name: string,
  parentKey: string | null,
  purpose: string | null = null,
): TreeEntry {
  return {
    key: `${kind}:${id}`,
    parentKey,
    kind,
    id,
    name,
    purpose,
    claimed: resources,
  };
}

/** Builds one inventory machine view for topology workspace tests. */
function machineView(
  dependencyTree: TreeEntry[],
  overrides: Partial<Machine> = {},
): Machine {
  const host = dependencyTree.find((entry) => entry.kind === "machine");
  return {
    machineId: host?.id ?? machineId,
    name: host?.name ?? "Host",
    source: "local",
    cloudAccountId: null,
    usageMode: "dedicated",
    admission: "enabled",
    version: 1,
    humanPresence: "unknown",
    deviceBindingRequired: false,
    deviceEnrollmentId: null,
    budget: {},
    available: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
    capacity: resources,
    systemReserve: resources,
    physicalUsage: resources,
    workloadUsage: resources,
    holds: [],
    dependencyTree,
    canAdmitTenants: true,
    disabledReasons: [],
    nodes: [],
    ...overrides,
  };
}

/** Builds one authoritative environment view scoped to the requested target. */
function environmentView(
  id: string,
  machineId: string,
  nodeId: string,
): EnvironmentView {
  const at = "2026-12-06T12:00:00.000Z";
  return {
    id,
    name: "Environment",
    kind: "tenant",
    environmentType: "container",
    ticketId: "62b33d2d-f7f0-4bdf-9363-399a699b2e93",
    ticketConsumerId: tenantA,
    ticketPhase: "ready",
    parentEnvironmentId: null,
    machineId,
    nodeId,
    poolId: childPoolId,
    runtimeId: null,
    provider: "docker",
    architecture: "amd64",
    guestOs: "linux",
    generation: 1,
    desiredState: "present",
    observedState: "running",
    cleanupStatus: "pending",
    drainRequested: false,
    createdAt: at,
    updatedAt: at,
    lease: null,
    resources: null,
    networkMode: null,
    latestOperation: null,
    storage: [],
  };
}

/** Mounts a console component and flushes its initial requests. */
async function mount(element: ReactNode): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(element));
  return host;
}

afterEach(async () => {
  await act(async () => {
    roots.splice(0).forEach((root) => root.unmount());
  });
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

it("shows only the selected engine family's installation options", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  vi.spyOn(client.admin.inventory, "machineEngines").mockResolvedValue({
    installOptions: [
      {
        id: "docker:ubuntu-system",
        family: "docker",
        provider: "docker",
        name: "Docker Engine",
        status: "installed",
      },
      {
        id: "hyperv:native",
        family: "vm",
        provider: "hyperv",
        name: "Hyper-V",
        status: "available",
      },
    ],
    instances: [
      {
        id: "docker:system",
        provider: "docker",
        name: "Docker",
        version: "29.1.3",
        nativeId: "system",
        state: "managed",
        scope: "instance",
        canAdopt: false,
        canUninstall: true,
        nodes: [{ id: runtimeId, name: "Docker", active: true }],
        retirement: null,
      },
    ],
    docker: { operation: null },
    vm: { operation: null },
  });
  const install = vi
    .spyOn(client.admin.inventory, "installMachineEngine")
    .mockResolvedValue({ operationId: runtimeId });
  const host = await mount(
    <MachineEnginesPanel
      client={client}
      machineId={machineId}
      usageMode="dedicated"
      connected
      allowVmSetup
      navigate={vi.fn()}
      onChanged={vi.fn()}
      vmTransport={null}
    />,
  );
  const open = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "安装引擎",
  )!;
  await act(async () => open.click());
  const options = host.querySelector('[aria-label="支持的引擎安装方案"]')!;
  expect(options.textContent).toContain("Docker Engine已安装");
  expect(options.textContent).not.toContain("Hyper-V");
  expect(options.querySelector('[aria-label="安装 Docker Engine"]')).toBeNull();
  await act(async () =>
    host.querySelector<HTMLInputElement>('input[value="vm"]')!.click(),
  );
  expect(options.textContent).not.toContain("Docker Engine");
  expect(options.textContent).toContain("如需重启，Windows 将自动重启");
  const hyperv = options.querySelector<HTMLButtonElement>(
    '[aria-label="安装 Hyper-V"]',
  )!;
  expect(hyperv.disabled).toBe(false);
  await act(async () => hyperv.click());
  expect(install).toHaveBeenCalledExactlyOnceWith(machineId, "hyperv:native");
  await act(async () =>
    host.querySelector<HTMLInputElement>('input[value="docker"]')!.click(),
  );
  expect(options.textContent).not.toContain("Hyper-V");
  const engine = host.querySelector('[aria-label="Docker Engine"] li')!;
  expect(engine.querySelector('a[aria-label="定位节点"] svg')).toBeTruthy();
  expect(engine.textContent).not.toContain("查看节点");
  const detach = engine.querySelector<HTMLButtonElement>(
    "button.warning-button",
  )!;
  const uninstall = engine.querySelector<HTMLButtonElement>(
    "button.danger-button",
  )!;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const retire = vi.spyOn(client.admin.inventory, "retireEngine");
  await act(async () => detach.click());
  await act(async () => uninstall.click());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(retire).not.toHaveBeenCalled();
});

it("recognizes a VM ancestor through capacity pools and engine nodes", () => {
  const host = resource("machine", machineId, "Host", null);
  const rootPool = resource("pool", "root", "Root", host.key);
  const hostEngine = resource("node", "host-engine", "VM Engine", rootPool.key);
  const vm = {
    ...resource("allocation", "vm", "VM", hostEngine.key),
    runtime: { kind: "os", os: "linux", architecture: "amd64" },
  } satisfies TreeEntry;
  const childPool = resource("pool", "child", "Guest capacity", vm.key);
  const childEngine = resource(
    "node",
    "child-engine",
    "Guest engine",
    childPool.key,
  );
  const tree = [host, rootPool, hostEngine, vm, childPool, childEngine];
  expect(isInVmTree(tree, hostEngine.key)).toBe(false);
  expect(isInVmTree(tree, vm.key)).toBe(true);
  expect(isInVmTree(tree, childEngine.key)).toBe(true);
});

it("manages the Controller address and Registry from the Hitchlet root configuration subtab", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
    fetch: async (): Promise<Response> => new Response(null, { status: 503 }),
  });
  vi.spyOn(client.admin, "machines").mockResolvedValue([]);
  vi.spyOn(client.admin.inventory, "cloudAccounts").mockResolvedValue({
    credentialsAvailable: true,
    accounts: [],
    providers: [],
  });
  let controllerOrigin: string | null = null;
  const deploymentOrigin = "http://127.0.0.1:14301";
  vi.spyOn(client.admin.inventory, "controllerAddress").mockImplementation(
    async () => ({
      origin: controllerOrigin,
      deploymentOrigin,
    }),
  );
  const saveAddress = vi
    .spyOn(client.admin.inventory, "saveControllerAddress")
    .mockImplementation(async (origin) => {
      controllerOrigin = origin;
      return { origin, deploymentOrigin };
    });
  const source = {
    id: "registry",
    name: "Registry",
    origin: "https://old.example.com",
    cacheOrigin: null,
    version: 1,
    hasCredential: true,
  };
  const origin = "http://127.0.0.1:15000";
  vi.spyOn(client.artifactSources, "settings").mockResolvedValue(source);
  const save = vi
    .spyOn(client.artifactSources, "save")
    .mockResolvedValue({ ...source, version: 2, origin });
  const catalogue = vi
    .spyOn(client.artifactSources, "listForDisplay")
    .mockResolvedValue({ sources: [source], artifacts: [] });
  const check = vi
    .spyOn(client.artifactSources, "check")
    .mockResolvedValue({ origin: true, cache: true });
  window.history.replaceState(
    null,
    "",
    "/environments?view=topology&resource=hitchlet",
  );
  const host = await mount(
    <TopologyWorkspace
      client={client}
      route={workspaceRoute(window.location)}
      navigate={vi.fn()}
      connection="connected"
      canWrite
      refreshRevision={0}
      onUnauthorized={vi.fn()}
      rootActions={() => (
        <ManagementConsole
          resourceInspector
          client={client}
          principal={{
            consumerId: tenantA,
            role: "admin",
            source: "session",
            scopes: ["tickets:revoke"],
          }}
        />
      )}
    />,
  );
  const rootTabs = Array.from(
    host.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
  );
  expect(rootTabs.map((button) => button.textContent)).toEqual([
    "信息",
    "配置",
  ]);
  expect(host.textContent).not.toContain("制品源");
  await act(async () => rootTabs[1]!.click());
  const address = host.querySelector<HTMLFormElement>(
    'form[aria-label="Hitchlet 访问域名"]',
  )!;
  const field = address.querySelector<HTMLInputElement>(
    'input[name="controller-origin"]',
  )!;
  expect(field.placeholder).toBe(deploymentOrigin);
  const setAddress = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  const enterAddress = (value: string) =>
    act(async () => {
      setAddress?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await enterAddress("hitchlet.lan");
  await act(async () => address.querySelector("button")?.click());
  expect(saveAddress).toHaveBeenLastCalledWith("https://hitchlet.lan");
  expect(field.value).toBe("https://hitchlet.lan");
  await enterAddress("");
  await act(async () => address.querySelector("button")?.click());
  expect(saveAddress).toHaveBeenLastCalledWith(null);
  const sources = Array.from(
    host.querySelectorAll<HTMLButtonElement>(
      'nav[aria-label="管理页面"] button',
    ),
  ).find((button) => button.textContent === "制品源")!;
  expect(host.querySelector('[aria-label="制品源设置"]')).toBeNull();
  await act(async () => sources.click());
  expect(sources.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector('[aria-label="制品目录"]')).toBeNull();
  expect(host.textContent).not.toContain("发布制品");
  const panel = host.querySelector('[aria-label="制品源设置"]')!;
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(panel.querySelectorAll("button")).find(
        (item) => item.textContent === label,
      );
      expect(button).toBeDefined();
      button!.click();
    });
  await click("编辑源");
  panel.querySelector<HTMLInputElement>('input[name="origin"]')!.value = origin;
  panel.querySelector<HTMLInputElement>('input[name="username"]')!.value =
    "hitchlet";
  panel.querySelector<HTMLInputElement>('input[name="password"]')!.value =
    "test-only";
  await click("保存源");
  expect(save).toHaveBeenCalledWith("registry", {
    origin,
    version: 1,
    credential: { username: "hitchlet", password: "test-only" },
  });
  await click("验证连接");
  expect(check).toHaveBeenCalledWith("registry");
  expect(panel.querySelector('[role="status"]')?.textContent).toContain(
    "Registry 目录可读取",
  );
  expect(catalogue).not.toHaveBeenCalled();
});

it("manages public cloud accounts through the public cloud node", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
    fetch: async (): Promise<Response> => new Response(null, { status: 503 }),
  });
  vi.spyOn(client.admin, "machines").mockResolvedValue([]);
  vi.spyOn(client.admin.inventory, "cloudAccounts").mockResolvedValue({
    credentialsAvailable: true,
    accounts: [],
    providers: [
      {
        id: "azure",
        resourceKind: "compute",
        credentialKind: "azure-service-principal",
        available: false,
      },
    ],
  });
  const props = {
    client,
    navigate: vi.fn(),
    connection: "connected" as const,
    canWrite: true,
    refreshRevision: 0,
    onUnauthorized: vi.fn(),
    rootActions: () => (
      <ManagementConsole
        resourceInspector
        client={client}
        principal={{
          consumerId: tenantA,
          role: "admin",
          source: "session",
          scopes: [],
        }}
      />
    ),
  };

  window.history.replaceState(
    null,
    "",
    "/environments?view=topology&resource=hitchlet",
  );
  const installation = await mount(
    <TopologyWorkspace {...props} route={workspaceRoute(window.location)} />,
  );
  const settings = Array.from(
    installation.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
  ).find((button) => button.textContent === "配置");
  expect(settings).toBeDefined();
  await act(async () => settings?.click());
  const sections = Array.from(
    installation.querySelectorAll('nav[aria-label="管理页面"] button'),
    (button) => button.textContent,
  );
  expect(sections).toContain("后端与节点");
  expect(sections).not.toContain("公有云");

  window.history.replaceState(
    null,
    "",
    "/environments?view=topology&resource=public-cloud",
  );
  const publicCloud = await mount(
    <TopologyWorkspace {...props} route={workspaceRoute(window.location)} />,
  );
  const cloudSettings = publicCloud.querySelector<HTMLButtonElement>(
    'button[role="tab"]:last-child',
  );
  expect(cloudSettings?.textContent).toBe("配置");
  await act(async () => cloudSettings?.click());
  const addCloud = Array.from(publicCloud.querySelectorAll("button")).find(
    (button) => button.textContent === "添加公有云",
  );
  expect(addCloud?.disabled).toBe(false);
});

it("marks authoritative topology states and distinguishes transitions from a confirmed stop", async () => {
  const nodes: readonly TreeEntry[] = [
    {
      ...resource("machine", "starting", "Starting host", null),
      status: {
        kind: "host",
        phase: "starting",
        state: ResourceNodeState.Initializing,
      },
    },
    {
      ...resource("node", "running", "Running engine", null),
      status: {
        kind: "vm_engine",
        phase: "running",
        state: ResourceNodeState.Running,
      },
    },
    {
      ...resource("allocation", "error", "Blocked container", null),
      status: {
        kind: "container",
        phase: "cleanup_blocked",
        state: ResourceNodeState.Error,
      },
    },
    {
      ...resource("allocation", "stopped", "Released VM", null),
      status: {
        kind: "virtual_machine",
        phase: "released",
        state: ResourceNodeState.Stopped,
      },
    },
    {
      ...resource("allocation", "reclaiming", "Reclaiming container", null),
      status: { kind: "container", phase: "reclaiming", state: null },
    },
    {
      ...resource("machine", "unreachable", "Unreachable host", null),
      status: { kind: "host", phase: "device_unreachable", state: null },
    },
    {
      ...resource("node", "unconfirmed", "Unconfirmed engine", null),
      status: {
        kind: "docker_engine",
        phase: "awaiting_confirmation",
        state: null,
      },
    },
  ];
  const connected = await mount(
    <ResourceTopologyCanvas
      items={nodes}
      connection="connected"
      selected={null}
      hrefFor={() => null}
      navigate={vi.fn()}
    />,
  );
  const expectations = [
    ["starting", "initializing", "唤醒中"],
    ["running", "running", "运行中"],
    ["error", "error", "回收受阻"],
    ["stopped", "stopped", "已归还"],
    ["reclaiming", "neutral", "回收中"],
    ["unconfirmed", "neutral", "状态待确认"],
    ["unreachable", "neutral", "设备失联"],
  ];
  for (const [id, marker, label] of expectations) {
    const card = connected.querySelector(`[data-resource-id="${id}"]`);
    expect(card?.getAttribute("data-status-indicator")).toBe(marker);
    const icon = card?.querySelector(".resource-node-indicator");
    expect(icon?.getAttribute("aria-hidden")).toBe(
      marker === "running" ? null : "true",
    );
    expect(icon?.textContent).toBe(marker === "error" ? "!" : "");
    expect(card?.querySelector("[data-resource-status]")?.textContent).toBe(
      marker === "running" ? undefined : label,
    );
    if (marker === "running")
      expect(icon?.getAttribute("aria-label")).toBe(label);
  }

  const disconnected = await mount(
    <ResourceTopologyCanvas
      items={nodes}
      connection="unavailable"
      selected={null}
      hrefFor={() => null}
      navigate={vi.fn()}
    />,
  );
  expect(
    disconnected.querySelectorAll('[data-status-indicator="neutral"]'),
  ).toHaveLength(nodes.length);
  for (const label of disconnected.querySelectorAll("[data-resource-status]")) {
    expect(label.textContent).toBe("控制器连接不可用");
  }
});

it("removes confirmed returns and their descendants while keeping stopped and unresolved resources", () => {
  const host: TreeEntry = {
    ...resource("machine", machineId, "Powered-off host", null),
    status: {
      kind: "host",
      phase: "powered_off",
      state: ResourceNodeState.Stopped,
    },
  };
  const engine = resource("node", "hyperv", "Hyper-V", host.key);
  const released: TreeEntry = {
    ...resource("allocation", "returned", "Returned VM", engine.key),
    status: {
      kind: "virtual_machine",
      phase: "released",
      state: ResourceNodeState.Stopped,
    },
  };
  const pool = resource("pool", "returned-pool", "Former pool", released.key);
  const retiredEngine = resource(
    "node",
    "retired-engine",
    "Former engine",
    pool.key,
  );
  const retiredContainer = resource(
    "allocation",
    "retired-container",
    "Former container",
    retiredEngine.key,
  );
  const ownerReleased: TreeEntry = {
    ...resource("node", "owner-released", "Released engine binding", host.key),
    status: {
      kind: "docker_engine",
      phase: "owner_released",
      state: ResourceNodeState.Stopped,
    },
  };
  const reclaiming: TreeEntry = {
    ...resource("allocation", "reclaiming", "Reclaiming VM", engine.key),
    status: { kind: "virtual_machine", phase: "reclaiming", state: null },
  };
  const blocked: TreeEntry = {
    ...resource("allocation", "blocked", "Blocked VM", engine.key),
    status: {
      kind: "virtual_machine",
      phase: "cleanup_blocked",
      state: ResourceNodeState.Error,
    },
  };
  const inventory = [
    retiredContainer,
    ownerReleased,
    reclaiming,
    pool,
    released,
    host,
    retiredEngine,
    engine,
    blocked,
  ];
  const { entries, returnedKeys } = resourceTopology(
    [
      {
        machineId,
        source: "local",
        cloudAccountId: null,
        dependencyTree: inventory,
      },
    ],
    null,
  );
  expect(
    entries.filter((item) => "claimed" in item).map((item) => item.key),
  ).toEqual([reclaiming.key, host.key, engine.key, blocked.key]);
  expect(returnedKeys).toEqual(
    new Set([
      ownerReleased.key,
      released.key,
      pool.key,
      retiredEngine.key,
      retiredContainer.key,
    ]),
  );
});

it("groups actual inventory by its cloud account and keeps registered equipment under private cloud", () => {
  const azureVm = resource("machine", "vm-azure", "Azure VM", null);
  const local = resource("machine", "device", "Registered device", null);
  const pool = resource("pool", "device-pool", "Local pool", local.key);
  const edge = resource("machine", "edge-fact", "Edge fact", null);
  const unbound = resource("machine", "unbound", "Unbound machine", null);
  const { entries: nodes } = resourceTopology(
    [
      {
        machineId: local.id,
        source: "local",
        cloudAccountId: null,
        dependencyTree: [local, pool],
      },
      {
        machineId: azureVm.id,
        source: "cloud",
        cloudAccountId: "azure-account",
        dependencyTree: [azureVm],
      },
      {
        machineId: edge.id,
        source: "cloud",
        cloudAccountId: "edge-account",
        dependencyTree: [edge],
      },
      {
        machineId: unbound.id,
        source: "cloud",
        cloudAccountId: null,
        dependencyTree: [unbound],
      },
    ],
    {
      credentialsAvailable: true,
      accounts: [
        {
          id: "azure-account",
          name: "Azure account",
          provider: "azure",
          version: 1,
        },
        {
          id: "edge-account",
          name: "Cloudflare account",
          provider: "cloudflare",
          version: 1,
        },
      ],
      providers: [
        {
          id: "azure",
          resourceKind: "compute",
          credentialKind: "azure-service-principal",
          available: false,
        },
        {
          id: "cloudflare",
          resourceKind: "edge",
          credentialKind: "cloudflare-api-token",
          available: false,
        },
        {
          id: "aws",
          resourceKind: "compute",
          credentialKind: "access-key",
          available: false,
        },
      ],
    },
  );
  expect(
    nodes
      .filter((node) => node.parentKey === "hitchlet")
      .map((node) => node.name),
  ).toEqual(["公有云", "私有云"]);
  expect(
    nodes
      .filter((node) => node.parentKey === "public-cloud")
      .map((node) => node.name),
  ).toEqual(["Azure account", "Cloudflare account"]);
  expect(nodes.find((node) => node.key === azureVm.key)).toMatchObject({
    parentKey: "cloud-account:azure-account",
    kind: "cloud-vm",
  });
  expect(
    nodes
      .filter((node) => node.parentKey === "private-cloud")
      .map((node) => node.key),
  ).toEqual([local.key]);
  expect(nodes.some((node) => node.key === pool.key)).toBe(false);
  expect(
    nodes.some((node) => node.key === edge.key || node.key === unbound.key),
  ).toBe(false);
});

it.each([
  ["amd64", "windows", "hyperv"],
  ["arm64", "macos", "tart"],
] as const)(
  "shows the %s host, VM engine, guest, Docker engine, and container without capacity nodes",
  (architecture, os, provider) => {
    const host: TreeEntry = {
      ...resource("machine", machineId, os, null),
      runtime: { kind: "os", os, architecture },
    };
    const rootPool = resource("pool", "root", "Root pool", host.key);
    const hypervisor: TreeEntry = {
      ...resource("node", provider, provider, rootPool.key),
      runtime: {
        kind: "virtual-machine-engine",
        provider,
        connection: "verified",
      },
    };
    const guest: TreeEntry = {
      ...resource("allocation", "vm", "Ubuntu", hypervisor.key),
      runtime: { kind: "os", os: "linux", architecture },
    };
    const childPool = resource("pool", childPoolId, "Guest pool", guest.key);
    const docker: TreeEntry = {
      ...resource("node", runtimeId, "Docker Engine", childPool.key),
      runtime: {
        kind: "docker-engine",
        provider: "docker",
        connection: "verified",
      },
    };
    const ownerMissing: TreeEntry = {
      ...resource("node", "orphan", "Docker Engine", "pool:missing"),
      runtime: {
        kind: "docker-engine",
        provider: "docker",
        connection: "verified",
      },
    };
    const container = resource("allocation", tenantA, "Container", docker.key);
    const { entries } = resourceTopology(
      [
        {
          machineId,
          source: "local",
          cloudAccountId: null,
          dependencyTree: [
            host,
            rootPool,
            hypervisor,
            guest,
            childPool,
            docker,
            container,
            ownerMissing,
          ],
        },
      ],
      null,
    );
    const parent = (key: string) =>
      entries.find((entry) => entry.key === key)?.parentKey;
    expect(entries.some((entry) => entry.kind === "pool")).toBe(false);
    expect(parent(hypervisor.key)).toBe(host.key);
    expect(parent(guest.key)).toBe(hypervisor.key);
    expect(parent(docker.key)).toBe(guest.key);
    expect(parent(container.key)).toBe(docker.key);
    for (const entry of [host, hypervisor, guest, docker, container]) {
      expect(
        entries.find((node) => node.key === entry.key)?.nativeArchitecture,
      ).toBe(architecture);
    }
    expect(
      entries.find((entry) => entry.key === ownerMissing.key)
        ?.nativeArchitecture,
    ).toBeUndefined();
    expect(guest.parentKey).toBe(hypervisor.key);
    expect(docker.parentKey).toBe(childPool.key);
  },
);

it("fits a full Hyper-V to Docker chain into a viewport narrower than the standard zoom range", async () => {
  const host: TreeEntry = {
    ...resource("machine", machineId, "Office host", null),
    runtime: {
      kind: "os",
      os: "windows",
      architecture: "amd64",
      release: "Microsoft Windows 11 Pro",
    },
  };
  const pool = resource("pool", "physical", "Physical pool", host.key);
  const hyperV: TreeEntry = {
    ...resource("node", "hyperv", "Hyper-V", pool.key),
    runtime: {
      kind: "virtual-machine-engine",
      provider: "hyperv",
      connection: "verified",
    },
  };
  const ubuntu: TreeEntry = {
    ...resource("allocation", "ubuntu", "Ubuntu", hyperV.key),
    runtime: {
      kind: "os",
      os: "linux",
      architecture: "amd64",
      release: "Ubuntu 24.04 LTS",
    },
  };
  const child = resource("pool", childPoolId, "Docker pool", ubuntu.key);
  const docker: TreeEntry = {
    ...resource("node", runtimeId, "Container runtime", child.key),
    runtime: {
      kind: "docker-engine",
      provider: "docker",
      connection: "verified",
      distribution: "Colima",
      version: "29.1.3",
    },
  };
  const allocation = resource(
    "allocation",
    tenantA,
    "Tenant",
    docker.key,
    "tenant",
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(334);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(340);
  const view = await mount(
    <ResourceTopologyCanvas
      items={resourceTopology(
        [
          {
            machineId,
            source: "local",
            cloudAccountId: null,
            dependencyTree: [
              host,
              pool,
              hyperV,
              ubuntu,
              child,
              docker,
              allocation,
            ],
          },
        ],
        null,
      ).entries.filter((item) => item.key !== "public-cloud")}
      connection="connected"
      selected={allocation.key}
      hrefFor={(item) => `/environments/${item.id}`}
      navigate={vi.fn()}
    />,
  );
  const fit = Array.from(view.querySelectorAll("button")).find(
    (button) => button.getAttribute("aria-label") === "适应窗口",
  )!;
  await act(async () => fit.click());
  const scroll = view.querySelector<HTMLElement>(".resource-topology-scroll")!;
  expect(parseFloat(scroll.style.width)).toBeLessThanOrEqual(334);
  expect(parseFloat(scroll.style.height)).toBeLessThanOrEqual(340);
  const viewport = view.querySelector<HTMLElement>(
    ".resource-topology-viewport",
  )!;
  const stage = view.querySelector<HTMLElement>(".resource-topology-stage")!;
  const fittedScale = stage.style.transform;
  const pan = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    deltaX: 48,
    deltaY: -24,
  });
  await act(async () => viewport.dispatchEvent(pan));
  expect(pan.defaultPrevented).toBe(true);
  expect(scroll.style.transform).toBe("translate(-24px, 12px)");
  expect(stage.style.transform).toBe(fittedScale);
  await act(async () =>
    viewport.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -60,
        clientX: 100,
        clientY: 100,
      }),
    ),
  );
  expect(stage.style.transform).not.toBe(fittedScale);
  await act(async () => fit.click());
  expect(scroll.style.transform).toBe("translate(0px, 0px)");
  expect(stage.style.transform).toBe(fittedScale);
  expect(view.querySelectorAll("[data-topology-edge]")).toHaveLength(6);
  expect(view.querySelector('[data-resource-kind="pool"]')).toBeNull();
  expect(
    Array.from(view.querySelectorAll("[data-platform-icon]"), (icon) => [
      icon.getAttribute("data-platform-icon"),
      icon.getAttribute("aria-hidden"),
    ]),
  ).toEqual([
    ["windows", "true"],
    ["virtualization", "true"],
    ["linux", "true"],
    ["docker", "true"],
  ]);
  expect(
    Array.from(
      view.querySelectorAll(".resource-runtime-badge"),
      (badge) => badge.textContent,
    ),
  ).toEqual(["Windows 11 Pro", "Hyper-V", "Ubuntu 24.04 LTS", "Colima"]);
  expect(
    Array.from(
      view.querySelectorAll(".resource-architecture-corner"),
      (badge) => [
        badge.closest("[data-node-key]")?.getAttribute("data-node-key"),
        badge.getAttribute("data-architecture"),
        badge.textContent,
      ],
    ),
  ).toEqual([
    [`machine:${machineId}`, "amd64", "x86-64"],
    ["node:hyperv", "amd64", "x86-64"],
    ["allocation:ubuntu", "amd64", "x86-64"],
    [`node:${runtimeId}`, "amd64", "x86-64"],
    [`allocation:${tenantA}`, "amd64", "x86-64"],
  ]);
  expect(view.textContent).not.toMatch(/\bL\d+ ·/);
  expect(
    view
      .querySelector('[data-node-key="node:hyperv"]')
      ?.getAttribute("data-runtime-kind"),
  ).toBe("virtual-machine-engine");
  const card = view.querySelector("[aria-current=location]");
  expect(card?.querySelector("strong")?.textContent).toBe(allocation.name);
  expect(card?.textContent).not.toContain("环境分配");
  expect(card?.textContent).not.toContain(tenantA.slice(0, 8));
  expect(card?.getAttribute("title")).toContain(tenantA);
});

it.each([
  [false, true],
  [true, true],
  [false, false],
] as const)(
  "keeps node detail and displays server lifecycle (archived: %s, lifecycle present: %s)",
  async (archived, lifecyclePresent) => {
    const host: TreeEntry = {
      ...resource("machine", machineId, "Ubuntu", null),
      runtime: {
        kind: "os",
        os: "linux",
        architecture: "amd64",
        release: "Ubuntu 24.04",
      },
    };
    const pool = resource("pool", childPoolId, "Docker pool", host.key);
    const docker: TreeEntry = {
      ...resource("node", runtimeId, "Docker", pool.key),
      runtime: {
        kind: "docker-engine",
        provider: "docker",
        connection: "verified",
      },
    };
    const a = resource(
      "allocation",
      tenantA,
      "tenant · running / pending",
      docker.key,
      "tenant",
    );
    const b: TreeEntry = {
      ...resource("allocation", tenantB, a.name, docker.key, "tenant"),
      status: archived
        ? {
            kind: "container",
            state: ResourceNodeState.Stopped,
            phase: "released",
          }
        : lifecyclePresent
          ? {
              kind: "container",
              state: ResourceNodeState.Running,
              phase: "running",
            }
          : { kind: "container", state: null, phase: "awaiting_confirmation" },
    };
    const machine: Machine = {
      machineId,
      name: host.name,
      usageMode: "dedicated",
      admission: "enabled",
      version: 1,
      humanPresence: "unknown",
      deviceBindingRequired: false,
      deviceEnrollmentId: null,
      budget: {},
      available: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
      capacity: resources,
      systemReserve: resources,
      source: "local",
      cloudAccountId: null,
      physicalUsage: resources,
      workloadUsage: resources,
      holds: [],
      dependencyTree: [host, pool, docker, a, b],
      canAdmitTenants: true,
      disabledReasons: [],
      nodes: [
        {
          id: runtimeId,
          name: docker.name,
          admission: "enabled",
          observedHealth: "healthy",
          poolId: childPoolId,
          parentAllocationId: null,
          dependencies: [host.key, pool.key],
          version: 1,
          canAdmit: true,
          disabledReasons: [],
          available: resources,
        },
      ],
    };
    const client = new HitchletClient(window.location.origin, {
      auth: { kind: "cookie", csrfToken: () => "" },
    });
    const reads = vi
      .spyOn(client.admin, "machines")
      .mockResolvedValue([machine]);
    vi.spyOn(client.admin.inventory, "cloudAccounts").mockResolvedValue({
      credentialsAvailable: true,
      accounts: [],
      providers: [],
    });
    const date = "2026-12-06T12:00:00.000Z";
    const ticketId = "62b33d2d-f7f0-4bdf-9363-399a699b2e93";
    const environment: EnvironmentView = {
      id: tenantB,
      name: "Development container",
      kind: "tenant",
      environmentType: "container",
      ticketId,
      ticketConsumerId: tenantA,
      ticketPhase: archived ? "released" : "ready",
      parentEnvironmentId: null,
      machineId,
      nodeId: runtimeId,
      poolId: childPoolId,
      runtimeId: null,
      provider: "docker",
      architecture: "amd64",
      guestOs: "linux",
      generation: 1,
      desiredState: archived ? "absent" : "present",
      observedState: archived ? "absent" : "running",
      cleanupStatus: archived ? "complete" : "pending",
      ...(lifecyclePresent
        ? {
            lifecycle: {
              phase: archived
                ? EnvironmentPhase.Released
                : EnvironmentPhase.Delivered,
              availability: archived
                ? EnvironmentAvailability.Unavailable
                : EnvironmentAvailability.Available,
              returnProgress: archived
                ? EnvironmentReturnProgress.Complete
                : EnvironmentReturnProgress.NotRequested,
            },
          }
        : {}),
      drainRequested: false,
      createdAt: date,
      updatedAt: date,
      lease: null,
      resources: null,
      networkMode: null,
      latestOperation: null,
      storage: [],
    };
    const environmentRead = vi
      .spyOn(client.environments, "get")
      .mockResolvedValue(environment);
    const profileRead = vi
      .spyOn(client.leaseMonitoring, "read")
      .mockResolvedValue({
        available: !archived,
        enabled: !archived,
        intervalSeconds: 1,
        retentionDays: 7,
        state: archived ? "off" : "running",
        latestAtMs: null,
        cpuLimitMillis: 750,
      });
    const historyRead = vi
      .spyOn(client.leaseMonitoring, "history")
      .mockResolvedValue({ samples: [], events: [] });
    const systemStatus = {
      available: true,
      enabled: true,
      intervalSeconds: 1,
      release: null,
      latestAtMs: null,
      processId: null,
      failure: null,
    };
    const nativeStatus = vi
      .spyOn(client.systemProfiles, "status")
      .mockResolvedValue(systemStatus);
    const nativeHistory = vi
      .spyOn(client.systemProfiles, "history")
      .mockResolvedValue({ samples: [], events: [] });
    const hostedTickets = vi
      .spyOn(client.admin.management, "tickets")
      .mockResolvedValue({
        observedAtMs: 0,
        items: [],
        nextCursor: null,
      });
    vi.spyOn(client.admin.management, "timeline").mockResolvedValue({
      operations: [],
      events: [],
    });
    window.history.replaceState(
      null,
      "",
      `/environments?view=topology&nodeId=${runtimeId}&allocationId=${tenantB}`,
    );
    const workspace = () => (
      <TopologyWorkspace
        client={client}
        route={workspaceRoute(window.location)}
        navigate={vi.fn()}
        connection="connected"
        canWrite
        refreshRevision={0}
        onUnauthorized={vi.fn()}
        nodeActions={(nodeId, refresh) => (
          <button key={nodeId} onClick={() => void refresh()}>
            Node refresh
          </button>
        )}
      />
    );
    const view = await mount(workspace());
    const selected = view.querySelector<HTMLAnchorElement>(
      ".resource-node-select[aria-current]",
    );
    expect(selected?.dataset.resourceId).toBe(archived ? runtimeId : tenantB);
    expect(view.querySelector(".workbench-detail h2")?.textContent).toBe(
      archived ? "Docker" : environment.name,
    );
    expect(view.textContent).not.toContain("依赖树与常开 Hold");
    expect(view.querySelector('[data-resource-kind="pool"]')).toBeNull();
    expect(
      view.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
    ).toBe("信息");
    expect(view.textContent).not.toContain(archived ? "环境状态" : "接单状态");
    const statusLabel = !archived && lifecyclePresent ? "运行中" : "状态待确认";
    expect(selected?.querySelector("[data-resource-status]")?.textContent).toBe(
      statusLabel === "运行中" ? undefined : statusLabel,
    );
    expect(
      view.querySelector(".resource-inspector [data-resource-status]")
        ?.textContent,
    ).toBe(statusLabel);
    const openTab = async (title: string) => {
      const tab = Array.from(
        view.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((button) => button.textContent === title)!;
      await act(async () => tab.click());
    };
    expect(
      Array.from(
        view.querySelectorAll('.resource-inspector [role="tab"]'),
        (tab) => tab.textContent,
      ),
    ).toEqual(["信息", "配置", "Ticket", "账本", "Profile"]);
    if (archived) {
      expect(view.querySelector('[aria-label="租约性能"]')).toBeNull();
      expect(profileRead).not.toHaveBeenCalled();
      expect(historyRead).not.toHaveBeenCalled();
      const overview = view.querySelector(
        '[aria-label="dockerd 进程 Profile 总览"]',
      );
      expect(overview?.querySelector("figure")?.textContent).toContain(
        "dockerd 进程负载趋势",
      );
      expect(nativeHistory).toHaveBeenCalledWith(
        "engine",
        runtimeId,
        expect.any(Number),
        expect.any(Number),
      );
      expect(
        overview
          ?.querySelector('.profile-heading [role="switch"]')
          ?.getAttribute("aria-checked"),
      ).toBe("true");
      expect(overview?.querySelector("select")).toBeNull();
      const engineRange = overview?.querySelector<HTMLInputElement>(
        'input[type="radio"][value="3600000"]',
      )!;
      await act(async () => engineRange.click());
      expect(engineRange.checked).toBe(true);
      await openTab("Profile");
      expect(
        view.querySelector<HTMLInputElement>(
          '[aria-label="dockerd 进程 Profile"] input[type="radio"]:checked',
        )?.value,
      ).toBe("3600000");
    } else {
      expect(
        view.querySelector('[aria-label="租约性能"]')?.textContent,
      ).toContain("Profile 总览");
      expect(profileRead).toHaveBeenCalledWith(ticketId);
      expect(historyRead.mock.calls[0]?.[0]).toBe(ticketId);
      const range = view.querySelector<HTMLInputElement>(
        '[aria-label="租约性能"] input[type="radio"][value="3600000"]',
      )!;
      await act(async () => range.click());
      await openTab("Profile");
      expect(
        view.querySelector('[aria-label="租约性能"]')?.textContent,
      ).toContain("工作负载性能");
      expect(
        view.querySelector<HTMLInputElement>(
          '[aria-label="租约性能"] input[type="radio"]:checked',
        )?.value,
      ).toBe("3600000");
      expect(view.textContent).not.toContain("开启监控");
    }
    await openTab("账本");
    expect(view.textContent).toContain(
      archived ? "所属容量池占用" : "环境预留容量",
    );
    await openTab("Ticket");
    if (archived) {
      expect(environmentRead).not.toHaveBeenCalled();
      expect(
        view.querySelector(`[data-node-key="allocation:${tenantB}"]`),
      ).toBeNull();
      expect(view.querySelector('[aria-label="关联环境 Ticket"]')).toBeNull();
      expect(view.textContent).toContain("该资源已归还。");
      expect(
        view.querySelector(
          `a[href="/tickets?scope=managed&phase=released&nodeId=${runtimeId}"]`,
        )?.textContent,
      ).toBe("查看已归还的 Ticket");
    } else {
      expect(environmentRead).toHaveBeenCalledExactlyOnceWith(tenantB);
      const allocation = view.querySelector('[aria-label="本环境 Ticket"]');
      expect(allocation?.textContent).toContain(environment.name);
      expect(
        allocation?.querySelector(
          `a[href="/environments/${tenantB}?scope=managed&show=all"]`,
        ),
      ).not.toBeNull();
      expect(
        allocation?.querySelector(
          `a[href="/tickets/${ticketId}?scope=managed"]`,
        ),
      ).not.toBeNull();
      expect(selected?.href).toContain(`resource=allocation%3A${tenantB}`);
      expect(selected?.querySelector("strong")?.textContent).toBe(b.name);
      expect(selected?.getAttribute("title")).toContain(tenantB);
      expect(selected?.textContent).not.toContain(tenantB.slice(0, 8));
      expect(
        view
          .querySelector(`a[data-resource-id="${tenantA}"]`)
          ?.getAttribute("title"),
      ).toContain(tenantA);
    }
    await openTab("配置");
    const refreshButton = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Node refresh",
    );
    if (archived) {
      expect(hostedTickets).toHaveBeenCalledExactlyOnceWith({
        nodeId: runtimeId,
        limit: 8,
      });
      await act(async () => refreshButton!.click());
      expect(reads).toHaveBeenCalledTimes(2);
      expect(
        Array.from(view.querySelectorAll("button")).filter(
          (button) => button.textContent === "Node refresh",
        ),
      ).toHaveLength(1);
      window.history.replaceState(
        null,
        "",
        `/environments?view=topology&resource=machine:${machineId}`,
      );
      const hostView = await mount(workspace());
      expect(
        hostView.querySelector('[aria-label="整机 Profile 总览"] figure')
          ?.textContent,
      ).toContain("整机负载趋势");
      expect(nativeHistory).toHaveBeenCalledWith(
        "host",
        machineId,
        expect.any(Number),
        expect.any(Number),
      );
      const hostFacts = hostView.querySelector(
        ".resource-inspector .workbench-facts",
      )!;
      const hostOverview = hostView.querySelector(
        '[aria-label="整机 Profile 总览"]',
      )!;
      expect(
        hostFacts.compareDocumentPosition(hostOverview) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(hostOverview.textContent).not.toContain(
        "各指标按所选时间窗峰值归一化",
      );
      expect(hostOverview.querySelectorAll('input[type="radio"]')).toHaveLength(
        4,
      );
      nativeStatus.mockResolvedValue({
        ...systemStatus,
        available: false,
        enabled: false,
      });
      nativeHistory.mockClear();
      const closedView = await mount(workspace());
      const closedOverview = closedView.querySelector(
        '[aria-label="整机 Profile 总览"]',
      )!;
      expect(
        closedOverview.querySelector(".profile-heading [role=status]")
          ?.textContent,
      ).toBe("已关闭");
      expect(
        closedOverview.querySelector(".profile-time-range, figure"),
      ).toBeNull();
      expect(closedOverview.textContent).not.toContain(
        "当前资源暂无可用于采样的 Runtime",
      );
      expect(nativeHistory).not.toHaveBeenCalled();
    } else {
      expect(hostedTickets).not.toHaveBeenCalled();
      expect(refreshButton).toBeUndefined();
    }
  },
);

it("retires the open device and scopes offline fallback to that archived device", async () => {
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
    fetch: async () => new Response(null, { status: 503 }),
  });
  const host = {
    ...resource("machine", machineId, "Ubuntu QA", null),
    status: {
      kind: "host",
      phase: "running",
      state: ResourceNodeState.Running,
    } as const,
    runtime: {
      kind: "os",
      os: "linux",
      architecture: "arm64",
      release: "Ubuntu 24.04 LTS",
    } as const,
  };
  const machine: Machine = {
    machineId,
    name: host.name,
    source: "local",
    cloudAccountId: null,
    usageMode: "dedicated",
    admission: "enabled",
    version: 1,
    humanPresence: "unknown",
    deviceBindingRequired: false,
    deviceEnrollmentId: null,
    budget: {},
    available: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
    capacity: resources,
    systemReserve: resources,
    physicalUsage: resources,
    workloadUsage: resources,
    holds: [],
    dependencyTree: [host],
    canAdmitTenants: true,
    disabledReasons: [],
    nodes: [],
  };
  type Retirement = Awaited<
    ReturnType<typeof client.admin.inventory.retireHost>
  >;
  let retirement: Retirement = {
    machineId,
    name: host.name,
    mode: null,
    state: "registered",
    deviceService: true,
    remoteSsh: true,
    affectedTickets: [],
    pendingAllocations: 0,
  };
  vi.spyOn(client.admin, "machines").mockImplementation(async () => [machine]);
  vi.spyOn(client.admin.inventory, "cloudAccounts").mockResolvedValue({
    credentialsAvailable: true,
    accounts: [],
    providers: [],
  });
  vi.spyOn(client.admin.inventory, "hostRetirements").mockImplementation(
    async () => [{ ...retirement, name: machine.name }],
  );
  vi.spyOn(client.admin.inventory, "deviceInventory").mockResolvedValue({
    lastSeenAtMs: 1796539200000,
    snapshot: {
      name: "ubuntu-test",
      os: "linux",
      version: "Ubuntu 24.04 LTS",
      architecture: "arm64",
      cpu: "ARM virtual CPU",
      physicalCores: 1,
      logicalCpu: 2,
      memoryMiB: 2048,
      diskMiB: 4096,
      addresses: [],
      backends: ["docker"],
      collectedAt: "2026-12-06T12:00:00.000Z",
      dockerEngines: [
        { nativeId: "engine", source: "Docker", version: "29.5.2" },
      ],
    },
  });
  vi.spyOn(client.admin.inventory, "machineEngines").mockResolvedValue({
    installOptions: [],
    docker: { operation: null },
    vm: { operation: null },
    instances: [
      {
        id: "docker:engine",
        provider: "docker",
        name: "Docker",
        version: "29.5.2",
        nativeId: "engine",
        state: "discovered",
        scope: "instance",
        canAdopt: true,
        canUninstall: false,
        nodes: [],
        retirement: null,
      },
    ],
  });
  vi.spyOn(client.admin.inventory, "devicePower").mockResolvedValue({
    connected: true,
    shutdown: true,
    restart: true,
    wake: false,
    forceShutdown: false,
    forceRestart: false,
    restorePower: false,
    policyStatus: "disabled",
    protection: null,
    affectedAllocations: 0,
    graceUntilMs: null,
    idleSinceMs: null,
  });
  vi.spyOn(client.remote, "desktopProtocol").mockResolvedValue(null);
  vi.spyOn(client.remote, "desktopConfiguration").mockResolvedValue({
    protocol: null,
    setupProtocol: "vnc",
  });
  vi.spyOn(client.systemProfiles, "status").mockResolvedValue({
    available: true,
    enabled: false,
    intervalSeconds: 5,
    release: null,
    latestAtMs: null,
    processId: null,
    failure: null,
  });
  const environmentRequests = vi.spyOn(
    client.admin.inventory,
    "engineEnvironments",
  );
  const rename = vi
    .spyOn(client.admin.inventory, "renameMachine")
    .mockImplementation(async (id, name) => {
      host.name = machine.name = name;
      return { machineId: id, name };
    });
  const policy = {
    preference: "regular",
    energySaving: false,
    idleMinutes: 30,
    graceMinutes: 5,
    wol: null,
    acRecoveryFallback: null,
  } as const;
  const wolOptions = [
    {
      name: "en0",
      address: "192.0.2.2",
      prefix: 24,
      macAddress: "12:34:56:78:90:ab",
      broadcastAddress: "192.0.2.255",
      automatic: true,
      relayName: "Studio",
      magic: true,
    },
    {
      name: "en1",
      address: "192.0.3.3",
      prefix: 24,
      macAddress: "12:34:56:78:90:ac",
      broadcastAddress: "192.0.3.255",
      automatic: false,
    },
  ];
  vi.spyOn(client.admin.inventory, "powerSettings").mockResolvedValue({
    ...policy,
    reportedAcRecovery: null,
    wolOptions,
  });
  const updatePower = vi
    .spyOn(client.admin.inventory, "updatePowerSettings")
    .mockImplementation(async (_, settings) => ({
      ...policy,
      preference: settings.preference,
      energySaving: settings.energySaving,
      wol: settings.wol,
      reportedAcRecovery: null,
      acRecoveryFallback: settings.acRecoveryFallback,
      wolOptions,
    }));
  const setUsageMode = vi
    .spyOn(client.admin.inventory, "setMachineUsageMode")
    .mockImplementation(async (id, mode) => {
      machine.usageMode = mode;
      return { machineId: id, usageMode: mode };
    });
  const changeAdmission = vi
    .spyOn(client.admin.management, "admission")
    .mockImplementation(async (_kind, id, update) => {
      machine.admission = update.admission;
      machine.version += 1;
      return { id, version: machine.version };
    });
  const retire = vi
    .spyOn(client.admin.inventory, "retireHost")
    .mockImplementation(async () => {
      retirement = {
        ...retirement,
        name: machine.name,
        state: "retired",
        mode: "normal",
      };
      return retirement;
    });
  window.history.replaceState(
    null,
    "",
    "/environments?resource=machine:" + machineId,
  );
  const view = await mount(
    <TopologyWorkspace
      client={client}
      route={workspaceRoute(window.location)}
      navigate={vi.fn()}
      connection="connected"
      canWrite
      refreshRevision={0}
      onUnauthorized={vi.fn()}
    />,
  );
  const inspector = () => view.querySelector(".resource-inspector")!;
  expect(inspector().textContent).toContain("使用方式完全托管");
  expect(
    [...inspector().querySelectorAll("h3")].map(
      (heading) => heading.textContent,
    ),
  ).toEqual(["硬件信息", "软件信息", "配置信息", "远程控制", "Profile 总览"]);
  const hardware = inspector().querySelector('[aria-label="硬件信息"]');
  expect(hardware?.textContent).toContain(
    "ARM virtual CPU · 1 个物理核心 · 2 个逻辑处理器",
  );
  expect(hardware?.textContent).toContain("2048 MiB");
  expect(
    inspector().querySelector('[aria-label="软件信息"]')?.textContent,
  ).toContain("Docker · 29.5.2");
  expect(
    inspector().querySelector('[aria-label="配置信息"]')?.textContent,
  ).toContain("最近同步");
  expect(inspector().querySelector('[aria-label="已打开的会话"]')).toBeNull();
  expect(
    inspector().querySelector('button[aria-label="新建 SSH 会话"]')
      ?.textContent,
  ).toBe("SSH");
  expect(inspector().textContent).not.toMatch(
    /现场使用|创建 Docker 容器|创建虚拟机/,
  );
  expect(environmentRequests).not.toHaveBeenCalled();
  const config = [
    ...inspector().querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ].find((button) => button.textContent === "配置")!;
  await act(async () => config.click());
  const settings = inspector().querySelector(
    '[role="tabpanel"]:not([hidden])',
  )!;
  const [operations, configuration, powerSettings, remoteManagement, engines] =
    settings.querySelectorAll(":scope > section");
  expect(
    [...settings.querySelectorAll(":scope > section > h3")].map(
      (heading) => heading.textContent,
    ),
  ).toEqual(["设备操作", "设备配置", "电源与策略", "远程管理"]);
  expect(
    [...operations!.querySelectorAll("button")].map(
      (button) => button.textContent,
    ),
  ).toEqual(["关机", "重启", "接单", "反注册", "强制反注册"]);
  expect(operations!.querySelectorAll("button:disabled")).toHaveLength(0);
  expect(
    operations!
      .querySelector('[role="switch"][aria-label^="关机"]')
      ?.getAttribute("aria-checked"),
  ).toBe("true");
  expect(operations!.querySelector("button.warning-button")?.textContent).toBe(
    "反注册",
  );
  expect(operations!.querySelector("button.danger-button")?.textContent).toBe(
    "强制反注册",
  );
  const editName = () =>
    configuration!.querySelector<HTMLButtonElement>(
      'button[aria-label="编辑机器名"]',
    )!;
  const nameField = () =>
    configuration!.querySelector<HTMLInputElement>(
      'input[aria-label="机器名"]',
    );
  expect(configuration!.textContent).toContain("Ubuntu QA");
  expect(configuration!.textContent).not.toMatch(/保存名称|保存使用方式/);
  expect(nameField()).toBeNull();
  await act(async () => editName().click());
  expect(document.activeElement).toBe(nameField());
  const typeName = async (name: string) =>
    act(async () => {
      const input = nameField()!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, name);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const key = async (key: string, isComposing = false) =>
    act(async () => {
      nameField()!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          isComposing,
          cancelable: true,
        }),
      );
    });
  await typeName("   ");
  await key("Enter");
  expect(nameField()?.getAttribute("aria-invalid")).toBe("true");
  expect(configuration!.querySelector('[role="alert"]')?.textContent).toContain(
    "机器名",
  );
  await typeName(" Ubuntu QA 新 ");
  await key("Enter", true);
  expect(rename).not.toHaveBeenCalled();
  await key("Escape");
  expect(nameField()).toBeNull();
  await act(async () => editName().click());
  expect(nameField()?.value).toBe("Ubuntu QA");
  await key("Enter");
  expect(rename).not.toHaveBeenCalled();
  expect(nameField()).toBeNull();
  expect(powerSettings!.getAttribute("aria-label")).toBe("电源与策略");
  expect(remoteManagement!.textContent).toContain("VNC未开通");
  expect(remoteManagement!.querySelector("button")?.textContent).toBe(
    "开通 VNC",
  );
  expect(engines?.getAttribute("aria-label")).toBe("引擎");
  expect(
    engines?.querySelector('[aria-label="Docker Engine"]')?.textContent,
  ).toContain("29.5.2");
  expect(
    engines?.querySelector('[aria-label="Docker Engine"] button')?.textContent,
  ).toBe("接管");
  const vmTab = engines?.querySelector<HTMLInputElement>('input[value="vm"]');
  await act(async () => vmTab?.click());
  expect(
    engines?.querySelector('[aria-label="VM Engine"]')?.textContent,
  ).toContain("暂无发现或已接管的引擎");
  const admission = operations!.querySelector<HTMLButtonElement>(
    '[role="switch"][aria-label="接单"]',
  )!;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await act(async () => admission.click());
  expect(confirm).toHaveBeenCalledWith("关闭接单（Ubuntu QA）？");
  expect(changeAdmission).not.toHaveBeenCalled();
  expect(admission.getAttribute("aria-checked")).toBe("true");
  confirm.mockReturnValueOnce(true);
  await act(async () => admission.click());
  expect(changeAdmission).toHaveBeenCalledExactlyOnceWith(
    "machines",
    machineId,
    expect.objectContaining({ admission: "disabled", expectedVersion: 1 }),
    expect.any(String),
  );
  expect(admission.getAttribute("aria-checked")).toBe("false");
  await act(async () => admission.click());
  expect(confirm).toHaveBeenLastCalledWith("开启接单（Ubuntu QA）？");
  expect(changeAdmission).toHaveBeenCalledTimes(1);
  confirm.mockReturnValueOnce(true);
  await act(async () => admission.click());
  expect(changeAdmission).toHaveBeenLastCalledWith(
    "machines",
    machineId,
    expect.objectContaining({ admission: "enabled", expectedVersion: 2 }),
    expect.any(String),
  );
  expect(admission.getAttribute("aria-checked")).toBe("true");
  const setting = (value: string) =>
    settings.querySelector<HTMLInputElement>(
      `input[type="radio"][value="${value}"]`,
    )!;
  expect(setting("dedicated").checked).toBe(true);
  expect(setting("regular").checked).toBe(true);
  expect(powerSettings!.querySelector("fieldset > p.muted")).toBeNull();
  expect(setting("unknown").checked).toBe(true);
  const help = powerSettings!.querySelector<HTMLButtonElement>(
    '[aria-label="来电自启说明"]',
  )!;
  expect(powerSettings!.textContent).not.toContain("设备未上报");
  await act(async () => help.focus());
  const tip = powerSettings!.querySelector('[role="tooltip"]')!;
  expect(tip.textContent).toContain("不会修改 BIOS");
  expect(help.getAttribute("aria-describedby")).toBe(tip.id);
  await act(async () => {
    help.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(powerSettings!.querySelector('[role="tooltip"]')).toBeNull();
  await act(async () => help.click());
  expect(powerSettings!.querySelector('[role="tooltip"]')).not.toBeNull();
  await act(async () => help.blur());
  expect(powerSettings!.querySelector('[role="tooltip"]')).toBeNull();
  expect(updatePower).not.toHaveBeenCalled();
  await act(async () => setting("shared").click());
  expect(setting("shared").checked).toBe(true);
  await act(async () =>
    powerSettings!
      .querySelector<HTMLButtonElement>('[aria-label="节能托管"]')!
      .click(),
  );
  await act(async () => setting("standby").click());
  expect(updatePower).toHaveBeenCalledExactlyOnceWith(machineId, {
    ...policy,
    preference: "standby",
  });
  expect(setting("standby").checked).toBe(true);
  const wolSwitch = () =>
    powerSettings!.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="局域网唤醒 · WOL"]',
    )!;
  expect(wolSwitch().getAttribute("aria-checked")).toBe("false");
  expect(powerSettings!.textContent).not.toContain("配置 WOL");
  await act(async () => wolSwitch().click());
  expect(updatePower).toHaveBeenLastCalledWith(machineId, {
    ...policy,
    preference: "standby",
    wol: { mode: "auto" },
  });
  expect(wolSwitch().getAttribute("aria-checked")).toBe("true");
  expect(powerSettings!.textContent).toContain("自动选择 · en0");
  expect(powerSettings!.textContent).toContain("预计发送端 · Studio");
  expect(powerSettings!.textContent).toContain("192.0.2.255");
  const advanced = powerSettings!.querySelector<HTMLSelectElement>(
    ".wol-settings select",
  )!;
  await act(async () => {
    advanced.value = "1";
    advanced.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () =>
    powerSettings!
      .querySelector<HTMLButtonElement>(
        ".wol-settings .workbench-toolbar button",
      )!
      .click(),
  );
  expect(updatePower).toHaveBeenLastCalledWith(machineId, {
    ...policy,
    preference: "standby",
    wol: { macAddress: "12:34:56:78:90:ac", broadcastAddress: "192.0.3.255" },
  });
  await act(async () => wolSwitch().click());
  const disabledRoute = {
    macAddress: "12:34:56:78:90:ac",
    broadcastAddress: "192.0.3.255",
    disabled: true,
  };
  expect(updatePower).toHaveBeenLastCalledWith(machineId, {
    ...policy,
    preference: "standby",
    wol: disabledRoute,
  });
  expect(wolSwitch().getAttribute("aria-checked")).toBe("false");
  await act(async () => wolSwitch().click());
  expect(powerSettings!.textContent).toContain("指定网卡 · en1");
  await act(async () => wolSwitch().click());
  expect(
    powerSettings!
      .querySelector('[aria-label="节能托管"]')
      ?.getAttribute("aria-checked"),
  ).toBe("true");
  await act(async () =>
    powerSettings!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click(),
  );
  expect(updatePower).toHaveBeenLastCalledWith(machineId, {
    ...policy,
    preference: "standby",
    energySaving: true,
    wol: disabledRoute,
  });
  await act(async () => setting("lastState").click());
  expect(updatePower).toHaveBeenLastCalledWith(machineId, {
    ...policy,
    preference: "standby",
    energySaving: true,
    wol: disabledRoute,
    acRecoveryFallback: "lastState",
  });
  expect(setting("lastState").checked).toBe(true);
  await act(async () => setting("unknown").click());
  expect(setting("unknown").checked).toBe(true);
  await act(async () => editName().click());
  await typeName("  Ubuntu QA 新  ");
  await key("Enter");
  expect(rename).toHaveBeenCalledExactlyOnceWith(machineId, "Ubuntu QA 新");
  expect(nameField()).toBeNull();
  expect(configuration!.textContent).toContain("Ubuntu QA 新");
  expect(inspector().querySelector("h2")?.textContent).toBe("Ubuntu QA 新");
  expect(setUsageMode).toHaveBeenCalledExactlyOnceWith(machineId, "shared");
  expect(inspector().textContent).toContain("出租额度");
  expect(inspector().querySelector("a[download]")).toBeNull();
  await act(async () =>
    operations!
      .querySelector<HTMLButtonElement>("button.danger-button")!
      .click(),
  );
  expect(confirm).toHaveBeenLastCalledWith(
    expect.stringContaining("Ubuntu QA 新"),
  );
  expect(retire).not.toHaveBeenCalled();
  const normal = [...inspector().querySelectorAll("button")].find(
    (button) => button.textContent === "反注册",
  )!;
  await act(async () => normal.click());
  expect(retire).toHaveBeenCalledExactlyOnceWith(machineId, "normal");
  expect(inspector().querySelector("h2")?.textContent).toBe(host.name);
  expect(inspector().textContent).toContain("本机清理（兜底）");
  expect(inspector().textContent).not.toContain("选择设备");
  expect(inspector().textContent).not.toContain("清理范围");
  expect(
    inspector()
      .querySelector('a[download="CleanMachine.sh"]')
      ?.getAttribute("href"),
  ).toBe("/join/CleanMachine.sh?machineId=" + machineId);
  expect(
    view.querySelectorAll(
      '[data-resource-id="' + machineId + '"][data-resource-kind]',
    ),
  ).toHaveLength(1);
});

it("links host environment creation to each verified engine node by identity", async () => {
  const host: TreeEntry = {
    ...resource("machine", machineId, "Ubuntu host", null),
    runtime: {
      kind: "os",
      os: "linux",
      architecture: "amd64",
      release: "Ubuntu 24.04 LTS",
    },
  };
  const pool = resource("pool", childPoolId, "Root pool", host.key);
  const docker: TreeEntry = {
    ...resource("node", runtimeId, "Docker", pool.key),
    runtime: {
      kind: "docker-engine",
      provider: "docker",
      connection: "verified",
      distribution: "Colima",
    },
  };
  const vmNodeId = "d2f4a9c8-3d7e-4a36-9b1c-2f9b4f4f7a10";
  const hyperv: TreeEntry = {
    ...resource("node", vmNodeId, "Hyper-V", pool.key),
    runtime: {
      kind: "virtual-machine-engine",
      provider: "hyperv",
      connection: "verified",
    },
  };
  // Another resource kind reusing an engine ID must not hide that engine.
  const decoy = resource(
    "allocation",
    runtimeId,
    "Same-id allocation row",
    pool.key,
    "tenant",
  );
  const dependencyTree = [host, pool, decoy, docker, hyperv];
  const machine = machineView(dependencyTree, {
    nodes: [
      {
        id: runtimeId,
        name: docker.name,
        admission: "enabled",
        observedHealth: "healthy",
        poolId: childPoolId,
        parentAllocationId: null,
        dependencies: [host.key, pool.key],
        version: 1,
        canAdmit: true,
        disabledReasons: [],
        available: resources,
      },
      {
        id: vmNodeId,
        name: hyperv.name,
        admission: "enabled",
        observedHealth: "healthy",
        poolId: childPoolId,
        parentAllocationId: null,
        dependencies: [host.key, pool.key],
        version: 1,
        canAdmit: true,
        disabledReasons: [],
        available: resources,
      },
    ],
  });
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
    fetch: async (): Promise<Response> => new Response(null, { status: 503 }),
  });
  vi.spyOn(client.admin, "machines").mockResolvedValue([machine]);
  vi.spyOn(client.admin.inventory, "cloudAccounts").mockResolvedValue({
    credentialsAvailable: true,
    accounts: [],
    providers: [],
  });
  vi.spyOn(client.admin.inventory, "hostRetirements").mockResolvedValue([]);
  window.history.replaceState(
    null,
    "",
    "/environments?resource=machine:" + machineId,
  );
  const view = await mount(
    <TopologyWorkspace
      client={client}
      route={workspaceRoute(window.location)}
      navigate={vi.fn()}
      connection="connected"
      canWrite
      refreshRevision={0}
      onUnauthorized={vi.fn()}
    />,
  );
  const config = [
    ...view.querySelectorAll<HTMLButtonElement>(
      '.resource-inspector [role="tab"]',
    ),
  ].find((button) => button.textContent === "配置")!;
  await act(async () => config.click());
  const links = Array.from(
    view.querySelectorAll<HTMLAnchorElement>(".resource-inspector a"),
  ).filter((link) => link.textContent?.startsWith("创建"));
  expect(links.map((link) => link.textContent)).toEqual([
    "创建 Docker 容器",
    "创建虚拟机",
  ]);
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    `/environments?view=acquire&nodeId=${runtimeId}&kind=container`,
    `/environments?view=acquire&nodeId=${vmNodeId}&kind=vm`,
  ]);
});

it("inspects a validation allocation without reading an environment identity", async () => {
  const host: TreeEntry = {
    ...resource("machine", machineId, "Ubuntu host", null),
    runtime: {
      kind: "os",
      os: "linux",
      architecture: "amd64",
      release: "Ubuntu 24.04 LTS",
    },
  };
  const pool = resource("pool", childPoolId, "Root pool", host.key);
  const docker = resource("node", runtimeId, "Docker", pool.key);
  const validationId = "8f6f2f4a-6e1c-4d3e-9f7e-5b8f0a1c2d3e";
  const validation: TreeEntry = {
    ...resource(
      "allocation",
      validationId,
      "Image validation",
      docker.key,
      "validation",
    ),
    status: {
      kind: "container",
      phase: "running",
      state: ResourceNodeState.Running,
    },
  };
  const machine = machineView([host, pool, docker, validation]);
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
    fetch: async (): Promise<Response> => new Response(null, { status: 503 }),
  });
  vi.spyOn(client.admin, "machines").mockResolvedValue([machine]);
  vi.spyOn(client.admin.inventory, "cloudAccounts").mockResolvedValue({
    credentialsAvailable: true,
    accounts: [],
    providers: [],
  });
  const environmentRead = vi.spyOn(client.environments, "get");
  window.history.replaceState(
    null,
    "",
    `/environments?resource=allocation:${validationId}`,
  );
  const view = await mount(
    <TopologyWorkspace
      client={client}
      route={workspaceRoute(window.location)}
      navigate={vi.fn()}
      connection="connected"
      canWrite={false}
      refreshRevision={0}
      onUnauthorized={vi.fn()}
    />,
  );
  expect(environmentRead).not.toHaveBeenCalled();
  expect(view.querySelector(".workbench-detail h2")?.textContent).toBe("容器");
  expect(view.textContent).toContain(validationId);
  expect(view.textContent).not.toContain("正在读取环境状态");
  expect(view.textContent).not.toContain("打开环境详情");
  const tickets = [
    ...view.querySelectorAll<HTMLButtonElement>(
      '.resource-inspector [role="tab"]',
    ),
  ].find((button) => button.textContent === "Ticket")!;
  await act(async () => tickets.click());
  expect(view.textContent).toContain("这个资源没有可查看的关联 Ticket。");
});

it("rejects environment details addressed to another node", async () => {
  const host: TreeEntry = {
    ...resource("machine", machineId, "Ubuntu host", null),
    runtime: {
      kind: "os",
      os: "linux",
      architecture: "amd64",
      release: "Ubuntu 24.04 LTS",
    },
  };
  const pool = resource("pool", childPoolId, "Root pool", host.key);
  const docker: TreeEntry = {
    ...resource("node", runtimeId, "Docker", pool.key),
    runtime: {
      kind: "docker-engine",
      provider: "docker",
      connection: "verified",
    },
  };
  const allocationId = "f4a7e6b0-2f0d-4d6e-9a8b-7c9d0e1f2a3b";
  const allocation = resource(
    "allocation",
    allocationId,
    "Tenant container",
    docker.key,
    "tenant",
  );
  const machine = machineView([host, pool, docker, allocation]);
  const client = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
    fetch: async (): Promise<Response> => new Response(null, { status: 503 }),
  });
  vi.spyOn(client.admin, "machines").mockResolvedValue([machine]);
  vi.spyOn(client.admin.inventory, "cloudAccounts").mockResolvedValue({
    credentialsAvailable: true,
    accounts: [],
    providers: [],
  });
  const environmentRead = vi
    .spyOn(client.environments, "get")
    .mockResolvedValue(
      environmentView(
        allocationId,
        machineId,
        "0d1f2e3a-4b5c-4d6e-8f7a-9b0c1d2e3f40",
      ),
    );
  window.history.replaceState(
    null,
    "",
    `/environments?resource=allocation:${allocationId}`,
  );
  const view = await mount(
    <TopologyWorkspace
      client={client}
      route={workspaceRoute(window.location)}
      navigate={vi.fn()}
      connection="connected"
      canWrite={false}
      refreshRevision={0}
      onUnauthorized={vi.fn()}
    />,
  );
  expect(environmentRead).toHaveBeenCalledWith(allocationId);
  expect(view.textContent).toContain("无法确认该环境与所选节点的关联。");
  expect(view.textContent).not.toContain("打开环境详情");
  expect(view.querySelector(".workbench-detail h2")?.textContent).toBe("容器");
});

it.each(["docker", "hyperv"] as const)(
  "configures the exact %s engine from its topology configuration tab",
  async (provider) => {
    const host = resource("machine", machineId, "Host", null);
    const pool = resource("pool", childPoolId, "Capacity pool", host.key);
    const engine: TreeEntry = {
      ...resource("node", runtimeId, provider, pool.key),
      runtime:
        provider === "docker"
          ? { kind: "docker-engine", provider, connection: "verified" }
          : {
              kind: "virtual-machine-engine",
              provider,
              connection: "verified",
            },
    };
    const machine = machineView([host, pool, engine], {
      nodes: [
        {
          id: runtimeId,
          name: provider,
          admission: "draining",
          observedHealth: "healthy",
          poolId: childPoolId,
          parentAllocationId: null,
          dependencies: [host.key, pool.key],
          version: 1,
          canAdmit: false,
          disabledReasons: ["engine_storage_unconfigured"],
          available: resources,
        },
      ],
    });
    const client = new HitchletClient(window.location.origin, {
      auth: { kind: "cookie", csrfToken: () => "" },
      fetch: async () => new Response(null, { status: 503 }),
    });
    const machines = vi
      .spyOn(client.admin, "machines")
      .mockResolvedValue([machine]);
    vi.spyOn(client.admin.inventory, "cloudAccounts").mockResolvedValue({
      credentialsAvailable: true,
      accounts: [],
      providers: [],
    });
    vi.spyOn(client.admin.inventory, "hostRetirements").mockResolvedValue([]);
    const otherId = tenantA;
    const read = vi
      .spyOn(client.admin.inventory, "machineEngines")
      .mockResolvedValue({
        installOptions: [],
        docker: { operation: null },
        vm: { operation: null },
        instances: [
          {
            id: "registered-engine",
            provider,
            name: provider,
            version: null,
            nativeId: null,
            state: "managed",
            scope: "runtime",
            canAdopt: false,
            canUninstall: false,
            nodes: [
              {
                id: otherId,
                name: "Sibling scope",
                active: true,
                runtimeId: tenantB,
                storage: { kind: "local", path: "/other", revisionId: tenantB },
              },
              {
                id: runtimeId,
                name: provider,
                active: true,
                runtimeId,
                storage: null,
              },
            ],
            retirement: null,
          },
        ],
      });
    const receipt = {
      kind: "nas" as const,
      path: provider === "hyperv" ? "E:\\Hitchlet" : "/mnt/hitchlet",
      revisionId: tenantB,
    };
    const save = vi
      .spyOn(client.admin.inventory, "configureEngineStorage")
      .mockResolvedValue(receipt);
    window.history.replaceState(
      null,
      "",
      "/environments?resource=node:" + runtimeId,
    );
    const nodeActions = vi.fn(() => null);
    const unauthorized = vi.fn();
    const view = await mount(
      <TopologyWorkspace
        client={client}
        route={workspaceRoute(window.location)}
        navigate={vi.fn()}
        connection="connected"
        canWrite
        refreshRevision={0}
        onUnauthorized={unauthorized}
        nodeActions={nodeActions}
      />,
    );
    const config = [
      ...view.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((button) => button.textContent === "配置")!;
    await act(async () => config.click());
    expect(read).toHaveBeenCalledExactlyOnceWith(machineId);
    expect(nodeActions).toHaveBeenCalledWith(
      runtimeId,
      expect.any(Function),
      true,
      expect.objectContaining({ storageBlocked: true }),
    );
    const section = view.querySelector('[aria-label="引擎存储"]')!;
    expect(section.textContent).toContain("存储未配置");
    expect(section.textContent).not.toContain("/other");

    await act(async () => section.querySelector("button")!.click());
    const type = section.querySelector("select")!;
    const directory = section.querySelector("input")!;
    await act(async () => {
      type.value = receipt.kind;
      type.dispatchEvent(new Event("change", { bubbles: true }));
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(directory, receipt.path);
      directory.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      section.querySelector<HTMLButtonElement>('[type="submit"]')!.click(),
    );
    expect(save).toHaveBeenCalledExactlyOnceWith(
      runtimeId,
      { kind: receipt.kind, path: receipt.path, expectedRevisionId: null },
      expect.any(String),
    );
    expect(section.textContent).toContain(receipt.path);
    expect(machines).toHaveBeenCalledTimes(2);
  },
);
