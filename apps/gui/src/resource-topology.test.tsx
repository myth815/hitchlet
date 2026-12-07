// @vitest-environment jsdom
import {
  EnvironmentAvailability,
  EnvironmentPhase,
  EnvironmentReturnProgress,
  HitchletClient,
  type EnvironmentView,
} from "@hitchlet/sdk";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TopologyWorkspace } from "./Environments.js";
import {
  ResourceTopologyCanvas,
  type TreeEntry,
} from "./ResourceTopologyCanvas.js";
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

it("fits a full Hyper-V to Docker chain into a viewport narrower than the standard zoom range", async () => {
  const host = resource("machine", machineId, "Windows", null);
  const pool = resource("pool", "physical", "Physical pool", host.key);
  const hyperV = resource("node", "hyperv", "Hyper-V", pool.key);
  const ubuntu = resource("allocation", "ubuntu", "Ubuntu", hyperV.key);
  const child = resource("pool", childPoolId, "Docker pool", ubuntu.key);
  const docker = resource("node", runtimeId, "Docker", child.key);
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
      items={[host, pool, hyperV, ubuntu, child, docker, allocation]}
      selected={allocation.key}
      hrefFor={(item) => `/environments/${item.id}`}
      navigate={vi.fn()}
    />,
  );
  const fit = Array.from(view.querySelectorAll("button")).find(
    (button) => button.textContent === "适应窗口",
  )!;
  await act(async () => fit.click());
  const scroll = view.querySelector<HTMLElement>(".resource-topology-scroll")!;
  expect(parseFloat(scroll.style.width)).toBeLessThanOrEqual(334);
  expect(parseFloat(scroll.style.height)).toBeLessThanOrEqual(340);
  expect(view.querySelectorAll("[data-topology-edge]")).toHaveLength(6);
  expect(view.querySelector("[aria-current=location]")?.textContent).toContain(
    tenantA.slice(0, 8),
  );
});

it.each([
  [false, true],
  [true, true],
  [false, false],
] as const)(
  "keeps node detail and displays server lifecycle (archived: %s, lifecycle present: %s)",
  async (archived, lifecyclePresent) => {
    const host = resource("machine", machineId, "Windows", null);
    const pool = resource("pool", childPoolId, "Docker pool", host.key);
    const docker = resource("node", runtimeId, "Docker", pool.key);
    const a = resource(
      "allocation",
      tenantA,
      "tenant · running / pending",
      docker.key,
      "tenant",
    );
    const b = resource("allocation", tenantB, a.name, docker.key, "tenant");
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
      policySource: "missing",
      physicalUsage: resources,
      workloadUsage: resources,
      shutdownDisabledReasons: [],
      holds: [],
      dependencyTree: [host, pool, docker, a, ...(archived ? [] : [b])],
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
      provider: "portainer",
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
      vsCodeMount: null,
      storage: [],
    };
    const environmentRead = vi
      .spyOn(client.environments, "get")
      .mockResolvedValue(environment);
    window.history.replaceState(
      null,
      "",
      `/environments?view=topology&nodeId=${runtimeId}&allocationId=${tenantB}`,
    );
    const view = await mount(
      <TopologyWorkspace
        client={client}
        route={workspaceRoute(window.location)}
        navigate={vi.fn()}
        connected
        canWrite
        refreshRevision={0}
        onUnauthorized={vi.fn()}
        nodeActions={(_, refresh) => (
          <button onClick={() => void refresh()}>Node refresh</button>
        )}
      />,
    );
    const selected = view.querySelector<HTMLAnchorElement>(
      ".resource-topology-node[aria-current]",
    );
    expect(selected?.dataset.resourceId).toBe(archived ? runtimeId : tenantB);
    expect(view.querySelector(".workbench-detail h2")?.textContent).toBe(
      "Docker",
    );
    expect(view.textContent).not.toContain("依赖树与常开 Hold");
    expect(environmentRead).toHaveBeenCalledExactlyOnceWith(tenantB);
    const allocation = view.querySelector('[aria-label="对应分配"]');
    expect(allocation?.textContent).toContain(
      lifecyclePresent ? (archived ? "已释放" : "运行中") : "状态未提供",
    );
    expect(
      allocation?.querySelector(
        `a[href="/environments/${tenantB}?scope=managed&show=all"]`,
      ),
    ).not.toBeNull();
    expect(
      allocation?.querySelector(`a[href="/tickets/${ticketId}?scope=managed"]`),
    ).not.toBeNull();

    if (!archived) {
      expect(selected?.href).toContain(
        `/environments/${tenantB}?scope=managed&show=all`,
      );
      expect(selected?.textContent).toContain(tenantB.slice(0, 8));
      expect(
        view.querySelector(`[data-resource-id="${tenantA}"]`)?.textContent,
      ).toContain(tenantA.slice(0, 8));
    }
    const refreshButton = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Node refresh",
    )!;
    await act(async () => refreshButton.click());
    expect(reads).toHaveBeenCalledTimes(2);
  },
);
