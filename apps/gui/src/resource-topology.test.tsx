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
          onCredentialIssued={vi.fn()}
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
        onCredentialIssued={vi.fn()}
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
    expect(label.textContent).toBe("状态待确认");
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
      hostObservation: {
        state: "missing",
        humanPresence: "unknown",
        cpuPercent: null,
        memoryPercent: null,
        memoryPressurePercent: null,
        memoryPressureSource: null,
        unmanagedActivityHold: null,
        receivedAtMs: null,
        probeStatus: null,
        sessionsComplete: null,
        interactiveSessionCount: null,
      },
      capacity: resources,
      systemReserve: resources,
      humanUsePolicy: null,
      source: "local",
      cloudAccountId: null,
      policySource: "missing",
      physicalUsage: resources,
      workloadUsage: resources,
      shutdownDisabledReasons: [],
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
          admissionMode: "observed_host",
          canAdmit: true,
          disabledReasons: [],
          available: resources,
          admissionAssurance: "complete_host",
          limitations: [],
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
        nodeActions={(_, refresh) => (
          <button onClick={() => void refresh()}>Node refresh</button>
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
      expect(overview?.querySelector("button")).toBeNull();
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
      ).toContain("容器 Profile 总览");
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
        closedOverview.querySelector("h3 + p[role=status]")?.textContent,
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
  const host = resource("machine", machineId, "Ubuntu QA", null);
  const machine: Machine = {
    machineId,
    name: host.name,
    source: "local",
    cloudAccountId: null,
    usageMode: "shared",
    admission: "enabled",
    version: 1,
    hostObservation: {
      state: "missing",
      humanPresence: "unknown",
      cpuPercent: null,
      memoryPercent: null,
      memoryPressurePercent: null,
      memoryPressureSource: null,
      unmanagedActivityHold: null,
      receivedAtMs: null,
      probeStatus: null,
      sessionsComplete: null,
      interactiveSessionCount: null,
    },
    capacity: resources,
    systemReserve: resources,
    humanUsePolicy: null,
    policySource: "missing",
    physicalUsage: resources,
    workloadUsage: resources,
    shutdownDisabledReasons: [],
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
    async () => [retirement],
  );
  const retire = vi
    .spyOn(client.admin.inventory, "retireHost")
    .mockImplementation(async () => {
      retirement = { ...retirement, state: "retired", mode: "normal" };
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
  const config = [
    ...inspector().querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ].find((button) => button.textContent === "配置")!;
  await act(async () => config.click());
  expect(inspector().querySelector("a[download]")).toBeNull();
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
