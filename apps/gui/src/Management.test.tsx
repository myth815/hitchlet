import { ValidationEvidence } from "./ValidationEvidence.js";
import { ProfileRevocation } from "./ProfileRevocation.js";
import { ConsumerSetup } from "./ConsumerSetup.js";
import { ControllerAddressSettings } from "./ControllerAddressSettings.js";
import { EventUpdates } from "./EventUpdates.js";
// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComputeClientError,
  HitchletClient,
  type AuthenticatedPrincipal,
} from "@hitchlet/sdk";
import { EngineEnvironmentPanel } from "./EngineEnvironmentPanel.js";
import { AuthorizedAcquire } from "./AuthorizedAcquire.js";
import { ManagementConsole } from "./ManagementConsole.js";
import { InventorySetup } from "./InventorySetup.js";
import { Observation, useManagementRead } from "./ManagementUI.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const id = "00000000-0000-4000-8000-000000000001",
  version = "00000000-0000-4000-8000-000000000002",
  network = "00000000-0000-4000-8000-000000000003";
const quota = {
  maxQueuedTickets: 10,
  maxActiveTickets: 1,
  maxLeaseTtlSeconds: 900,
  maxLifetimeSeconds: 3600,
  maxResources: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 4096 },
  defaultExpiryPolicyId: id,
};
const consumer = {
  id,
  name: "Scoped consumer",
  kind: "service",
  role: "consumer",
  status: "active",
  authorization: {
    imageIds: "all",
    nodeIds: "all",
    networkProfileIds: "all",
    storageProfileIds: [],
  },
  quota,
  version: 1,
  updatedAtMs: 1,
};
const catalog = {
  observedAtMs: 1,
  quota,
  versions: [
    {
      id: version,
      imageId: version,
      imageName: "Node workspace",
      version: "v1",
      architectures: ["arm64"],
      platforms: [
        {
          kind: "container",
          architecture: "arm64",
          guestOs: "linux",
          artifactId: id,
          digest: `sha256:${"a".repeat(64)}`,
          minimumResources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        },
      ],
    },
  ],
  networks: [
    {
      id: network,
      name: "Safe private network",
      revisionId: network,
      revision: 2,
    },
  ],
  nodes: [],
  storage: [],
};
const principal: AuthenticatedPrincipal = {
  consumerId: id,
  role: "admin",
  source: "session",
  scopes: [
    "tickets:read",
    "tickets:write",
    "tickets:revoke",
    "images:read",
    "events:read",
  ],
};
const roots: Root[] = [];
async function mount(node: React.ReactNode) {
  const element = document.createElement("div"),
    root = createRoot(element);
  roots.push(root);
  await act(async () => {
    root.render(node);
    await new Promise((r) => setTimeout(r, 0));
  });
  return { element, root };
}
async function click(element: Element, label: string) {
  const button = [...element.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(label),
  );
  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => {
    button.click();
    await new Promise((r) => setTimeout(r, 0));
  });
}
async function submit(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await new Promise((r) => setTimeout(r, 0));
  });
}
async function change(
  input: HTMLInputElement | HTMLSelectElement,
  value: string,
) {
  await act(async () => {
    const proto =
      input instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLSelectElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(
      new Event(input instanceof HTMLSelectElement ? "change" : "input", {
        bubbles: true,
      }),
    );
  });
}
afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(["read_only", "differencing"])(
  "submits a Windows VHDX by payload digest in %s mode",
  async (mode) => {
    const platform = {
      ...catalog.versions[0]!.platforms[0]!,
      kind: "vm",
      architecture: "amd64",
      guestOs: "windows",
    };
    const windowsCatalog = {
      ...catalog,
      versions: [
        {
          ...catalog.versions[0]!,
          architectures: ["amd64"],
          platforms: [platform],
        },
      ],
    };
    const client = new HitchletClient("https://controller.test", {
      fetch: async () => Response.json(windowsCatalog),
    });
    const acquire = vi.fn();
    const { element } = await mount(
      <AuthorizedAcquire
        client={client}
        canOperate
        busy={false}
        blocked={false}
        onAcquire={acquire}
      />,
    );
    const digest = "sha256:" + "c".repeat(64);
    await change(
      element.querySelector<HTMLSelectElement>('[aria-label="工具盘模式"]')!,
      mode,
    );
    await change(
      element.querySelector<HTMLInputElement>('[aria-label="工具盘摘要"]')!,
      digest,
    );
    const junctions = element.querySelector<HTMLTextAreaElement>(
      '[aria-label="工作区 Junction"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(junctions, "Lyra\\Saved\nUE\\Intermediate");
      junctions.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit(element.querySelector("form")!);
    expect(acquire.mock.calls[0]?.[0].resources.toolDisk).toEqual({
      mode,
      digest,
      workspaceJunctions: ["Lyra\\Saved", "UE\\Intermediate"],
    });
  },
);

describe("D24 structured GUI and recovery", () => {
  it("shows a single Hyper-V configuration with only applicable controls", async () => {
    const node = {
      id,
      name: "Hyper-V Engine",
      machineId: network,
      machineName: "Windows",
      architecture: "amd64" as const,
      admission: "disabled" as const,
      health: "unknown",
      version: 5,
    };
    const client = new HitchletClient("https://fixture.invalid", {
      auth: { kind: "cookie", csrfToken: "csrf" },
      fetch: async () => Response.json({ ...catalog, nodes: [node] }),
    });
    const refresh = vi.fn().mockResolvedValue(undefined);
    const target = {
      id,
      kind: "virtual-machine-engine" as const,
      provider: "hyperv" as const,
      observedHealth: "unknown",
      status: "运行中",
      hostEnabled: true,
      canAdmit: false,
    };
    const { element } = await mount(
      <ManagementConsole
        client={client}
        principal={principal}
        nodeOperationsFor={target}
        onCredentialIssued={vi.fn()}
        onNodeAdmissionChanged={refresh}
      />,
    );
    expect(element.querySelectorAll('[aria-label="节点维护"]')).toHaveLength(1);
    expect(element.textContent).toContain("引擎状态运行中");
    expect(element.textContent).toContain("接单状态未开启");
    expect(element.querySelector("input,select,button")).toBeNull();
    expect(element.textContent).not.toContain("disabled");
  });

  it("uses the selected node version and reason when resuming admission", async () => {
    const directory = {
      ...catalog,
      nodes: [
        {
          id,
          name: "Hyper-V Engine",
          machineId: network,
          machineName: "Windows",
          architecture: "amd64",
          admission: "draining",
          health: "healthy",
          version: 5,
        },
      ],
    };
    const write = vi.fn();
    const client = new HitchletClient("https://fixture.invalid", {
      auth: { kind: "cookie", csrfToken: "csrf" },
      fetch: async (input, init) => {
        if (init?.method === "GET") return Response.json(directory);
        write(new URL(String(input)).pathname, JSON.parse(String(init?.body)));
        return Response.json({ id, version: 6 });
      },
    });
    const refresh = vi.fn().mockResolvedValue(undefined);
    const { element } = await mount(
      <ManagementConsole
        client={client}
        principal={principal}
        onCredentialIssued={vi.fn()}
        nodeOperationsFor={{
          id,
          kind: "virtual-machine-engine",
          provider: "hyperv",
          observedHealth: "healthy",
          status: "运行中",
          hostEnabled: true,
          canAdmit: false,
        }}
        onNodeAdmissionChanged={refresh}
      />,
    );
    await click(element, "恢复接单");
    await change(element.querySelector("input")!, "维护完成");
    await submit(element.querySelector("form")!);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/v1/nodes/" + id + "/admission",
      {
        admission: "enabled",
        expectedVersion: 5,
        reason: "维护完成",
      },
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("loads the M0 empty real-connection directory through SDK inventory and keeps disabled-resource registration usable", async () => {
    const reads: string[] = [],
      writes: { path: string; body: unknown }[] = [];
    const client = new HitchletClient("https://m0.test", {
      auth: { kind: "cookie", csrfToken: "csrf" },
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (init?.method === "POST") {
          writes.push({ path, body: JSON.parse(String(init.body)) });
          return Response.json(
            {
              id,
              poolId: id,
              admission: "disabled",
              observedPower: "unknown",
              offline: false,
              capacity: { cpuMillis: 1000, memoryMiB: 2048, scratchMiB: 4096 },
            },
            { status: 201 },
          );
        }
        reads.push(path);
        if (path === "/v1/admin/installation")
          return Response.json({
            installationId: id,
            controllerEpoch: 1,
            platformNetworkDeny: {
              revisionId: id,
              revision: 1,
              managementDenyRules: [],
              reason: "explicit simulator seed",
            },
          });
        return Response.json([]);
      },
    });
    const { element } = await mount(
      <InventorySetup
        client={client}
        principal={principal}
        disabled={false}
        action={async (_label, work) => {
          await work("m0-register");
          return true;
        }}
      />,
    );
    expect(reads).toContain("/v1/provider-connections");
    expect(element.textContent).toContain("Docker 连接与节点");
    expect(element.textContent).not.toContain("Portainer HTTPS endpoint");
    expect(element.textContent).not.toContain("历史观测");
    const form = [...element.querySelectorAll("form")].find((f) =>
      f.textContent?.includes("登记物理 Machine"),
    )!;
    expect(
      (form.querySelector("fieldset") as HTMLFieldSetElement).disabled,
    ).toBe(false);
    await change(form.querySelector("input")!, "M0 disabled machine");
    await submit(form);
    expect(writes).toEqual([
      {
        path: "/v1/machines",
        body: {
          name: "M0 disabled machine",
          hostOs: "linux",
          architecture: "amd64",
          capacity: { cpuMillis: 1000, memoryMiB: 2048, scratchMiB: 4096 },
        },
      },
    ]);
  });
  it("chooses authorized version/network by name, previews with SDK and submits the immutable selection", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const client = new HitchletClient("https://controller.test", {
        fetch: async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path === "/v1/catalog") return Response.json(catalog);
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return Response.json({
            observedAtMs: 2,
            capacityGuaranteed: false,
            eligibleNodeIds: [],
            reasons: ["No capacity reserved"],
          });
        },
      }),
      acquire = vi.fn();
    const { element } = await mount(
      <AuthorizedAcquire
        client={client}
        canOperate
        busy={false}
        blocked={false}
        onAcquire={acquire}
      />,
    );
    expect(element.textContent).toContain("Safe private network");
    expect(element.textContent).toContain("Node workspace / v1");
    expect(
      element.querySelector('input[placeholder="粘贴已授权的 versionId"]'),
    ).toBeNull();
    await click(element, "可行性预检");
    await submit(element.querySelector("form")!);
    expect(calls[0]!.path).toBe("/v1/catalog/preview");
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({
        image: { versionId: version },
        networkProfileId: network,
        resources: expect.objectContaining({
          isolation: "shared_kernel",
          scratchEnforcement: "best_effort",
        }),
      }),
    );
  });
  it("drops an incompatible explicit architecture after changing the authorized version", async () => {
    const alternateVersionId = "00000000-0000-4000-8000-000000000008";
    const multiArchCatalog = {
      ...catalog,
      versions: [
        catalog.versions[0]!,
        {
          ...catalog.versions[0]!,
          id: alternateVersionId,
          version: "v2",
          architectures: ["amd64"],
          platforms: [
            {
              ...catalog.versions[0]!.platforms[0]!,
              architecture: "amd64",
            },
          ],
        },
      ],
    };
    const calls: { path: string; body: unknown }[] = [];
    const client = new HitchletClient("https://controller.test", {
        fetch: async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path === "/v1/catalog") return Response.json(multiArchCatalog);
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return Response.json({
            observedAtMs: 2,
            capacityGuaranteed: false,
            eligibleNodeIds: [],
            reasons: ["No capacity reserved"],
          });
        },
      }),
      acquire = vi.fn();
    const { element } = await mount(
      <AuthorizedAcquire
        client={client}
        canOperate
        busy={false}
        blocked={false}
        onAcquire={acquire}
      />,
    );
    const selects = element.querySelectorAll("select");
    await change(
      [...selects].find((s) =>
        [...s.options].some((o) => o.value === "arm64"),
      )!,
      "arm64",
    );
    await change(selects[0]!, alternateVersionId);
    await click(element, "可行性预检");
    expect(calls[0]!.path).toBe("/v1/catalog/preview");
    expect(calls[0]!.body).not.toHaveProperty("allowedArchitectures");
    await submit(element.querySelector("form")!);
    expect(acquire).toHaveBeenCalledWith(
      expect.not.objectContaining({ allowedArchitectures: ["arm64"] }),
    );
  });

  it("submits a Tart VM request with whole vCPUs, best-effort scratch, and no storage mounts", async () => {
    const vmVersionId = "00000000-0000-4000-8000-000000000005";
    const vmCatalog = {
      ...catalog,
      versions: [
        catalog.versions[0]!,
        {
          ...catalog.versions[0]!,
          id: vmVersionId,
          version: "v2",
          platforms: [
            {
              kind: "vm" as const,
              architecture: "arm64",
              guestOs: "macos",
              artifactId: "00000000-0000-4000-8000-000000000004",
              digest: `sha256:${"b".repeat(64)}`,
              minimumResources: {
                cpuMillis: 2000,
                memoryMiB: 2048,
                scratchMiB: 0,
              },
            },
          ],
        },
      ],
      storage: [
        {
          id: "00000000-0000-4000-8000-000000000006",
          name: "Authorized fixture storage",
          revisionId: "00000000-0000-4000-8000-000000000007",
          revision: 1,
          allowedSubpaths: ["work"],
          allowedModes: ["read_only"],
        },
      ],
    };
    const calls: { path: string; body: unknown }[] = [];
    const client = new HitchletClient("https://controller.test", {
        fetch: async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path === "/v1/catalog") return Response.json(vmCatalog);
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return Response.json({
            observedAtMs: 2,
            capacityGuaranteed: false,
            eligibleNodeIds: [],
            reasons: ["No capacity reserved"],
          });
        },
      }),
      acquire = vi.fn();
    const { element } = await mount(
      <AuthorizedAcquire
        client={client}
        canOperate
        busy={false}
        blocked={false}
        onAcquire={acquire}
      />,
    );
    const selects = element.querySelectorAll("select");
    const hardScratch = element.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
    await act(async () => {
      hardScratch.click();
    });
    expect(hardScratch.checked).toBe(true);
    await click(element, "添加授权挂载");
    expect(element.textContent).toContain("移除此挂载");
    await change(selects[0]!, vmVersionId);
    expect(hardScratch.disabled).toBe(true);
    expect(hardScratch.checked).toBe(false);
    expect(
      element.querySelector<HTMLInputElement>('input[type="number"]')?.step,
    ).toBe("1000");
    await click(element, "可行性预检");
    await submit(element.querySelector("form")!);
    expect(calls[0]!.path).toBe("/v1/catalog/preview");
    expect(calls[0]!.body).toMatchObject({
      image: { versionId: vmVersionId },
      kind: "vm",
      resources: {
        cpuMillis: 2000,
        isolation: "virtual_machine",
        scratchEnforcement: "best_effort",
      },
      storage: [],
    });
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "vm",
        resources: expect.objectContaining({
          cpuMillis: 2000,
          isolation: "virtual_machine",
          scratchEnforcement: "best_effort",
        }),
        storage: [],
      }),
    );
  });
  it("keeps viewer writes disabled while directory reads remain usable", async () => {
    const client = new HitchletClient("https://controller.test", {
        fetch: async () => Response.json(catalog),
      }),
      acquire = vi.fn();
    const { element } = await mount(
      <AuthorizedAcquire
        client={client}
        canOperate={false}
        busy={false}
        blocked={false}
        onAcquire={acquire}
      />,
    );
    expect(element.querySelector("fieldset")!.disabled).toBe(true);
    expect(element.textContent).toContain("当前身份没有 Ticket 写权限");
  });
  it("preserves a pending command across a view change and an older completion, then restores under StrictMode", async () => {
    const writes: { key: string | null; body: unknown }[] = [];
    let lose = true;
    let finishPolicy!: () => void;
    const client = new HitchletClient("https://controller.test", {
      auth: { kind: "cookie", csrfToken: "csrf" },
      fetch: async (input, init) => {
        const url = new URL(String(input)),
          path = url.pathname;
        if (path === "/v1/admin/overview")
          return Response.json({
            observedAtMs: 1,
            phases: {},
            cleanupBlocked: 0,
            unknownOperations: 0,
            machines: [],
            initialization: {
              connections: 0,
              machines: 0,
              nodes: 0,
              publishedVersions: 0,
            },
          });
        if (path === "/v1/admin/consumers" && init?.method !== "POST")
          return Response.json([consumer]);
        if (path === "/v1/admin/policies" && init?.method !== "POST")
          return Response.json([
            { id, name: "Destroy policy", version: 1, updatedAtMs: 1 },
          ]);
        if (path === `/v1/admin/consumers/${id}`) {
          writes.push({
            key: new Headers(init?.headers).get("Idempotency-Key"),
            body: JSON.parse(String(init?.body)),
          });
          if (lose) {
            lose = false;
            throw new TypeError("lost response after server mutation");
          }
          return Response.json({ ...consumer, version: 2 });
        }
        if (path === "/v1/admin/policies") {
          await new Promise<void>((resolve) => {
            finishPolicy = resolve;
          });
          return Response.json({
            id,
            name: "New destroy policy",
            version: 1,
            updatedAtMs: 2,
          });
        }
        return Response.json([]);
      },
    });
    const render = () => (
      <React.StrictMode>
        <ManagementConsole
          client={client}
          principal={principal}
          onCredentialIssued={() => {}}
        />
      </React.StrictMode>
    );
    const first = await mount(render());
    await click(first.element, "消费者与配额");
    const policyForm = first.element.querySelectorAll("form")[1]!;
    await change(policyForm.querySelector("input")!, "New destroy policy");
    await submit(policyForm);
    expect(finishPolicy).toBeTypeOf("function");
    await act(async () => first.root.unmount());
    roots.splice(roots.indexOf(first.root), 1);
    const second = await mount(render());
    await click(second.element, "消费者与配额");
    await change(second.element.querySelector("select")!, id);
    await submit(second.element.querySelector("form")!);
    expect(second.element.textContent).toContain("结果未知");
    expect(writes).toHaveLength(1);
    const saved = JSON.parse(
      sessionStorage.getItem(`hitchlet.management.requests.${id}`)!,
    );
    expect(
      saved.some(
        (command: { idempotencyKey: string }) =>
          command.idempotencyKey === writes[0]!.key,
      ),
    ).toBe(true);
    await act(async () => finishPolicy());
    const pending = JSON.parse(
      sessionStorage.getItem(`hitchlet.management.pending.${id}`)!,
    );
    expect(pending).toHaveLength(1);
    expect(pending[0].path).toBe(`PUT /v1/admin/consumers/${id}`);
    expect(pending[0].key).toBe(writes[0]!.key);
    await act(async () => second.root.unmount());
    roots.splice(roots.indexOf(second.root), 1);
    const third = await mount(render());
    await click(third.element, "按保存的原请求恢复");
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect(third.element.textContent).toContain("已按原方法");
    expect(sessionStorage.getItem(`hitchlet.management.requests.${id}`)).toBe(
      "[]",
    );
  });
  it("investigates a refreshed old pending command from its saved request even when 100 newer receipts omit it", async () => {
    const key = "old-unlisted",
      path = "POST /v1/admin/policies",
      calls: { path: string; method: string; body: unknown }[] = [];
    sessionStorage.setItem(
      `hitchlet.management.pending.${id}`,
      JSON.stringify([{ key, label: "Old policy", page: "consumers" }]),
    );
    sessionStorage.setItem(
      `hitchlet.management.requests.${id}`,
      JSON.stringify([
        {
          kind: "management",
          idempotencyKey: key,
          method: "POST",
          path: "/v1/admin/policies",
          body: { name: "Original policy" },
        },
      ]),
    );
    const client = new HitchletClient("https://controller.test", {
      auth: { kind: "cookie", csrfToken: "csrf" },
      fetch: async (input, init) => {
        const route = new URL(String(input)).pathname;
        calls.push({
          path: route,
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        if (route === "/v1/admin/overview")
          return Response.json({
            observedAtMs: 1,
            phases: {},
            cleanupBlocked: 0,
            unknownOperations: 0,
            machines: [],
            initialization: {
              connections: 0,
              machines: 0,
              nodes: 0,
              publishedVersions: 0,
            },
          });
        if (route === "/v1/admin/commands")
          return Response.json(
            Array.from({ length: 100 }, (_, i) => ({
              key: `new-${i}`,
              path,
              state: "completed",
              status: 201,
              createdAtMs: 2 + i,
              reviewedAtMs: null,
            })),
          );
        if (route === "/v1/admin/commands/review")
          return Response.json({
            key,
            path,
            state: "unknown",
            status: null,
            createdAtMs: 1,
            reviewedAtMs: 200,
          });
        return Response.json([]);
      },
    });
    const { element } = await mount(
      <React.StrictMode>
        <ManagementConsole
          client={client}
          principal={principal}
          onCredentialIssued={() => {}}
        />
      </React.StrictMode>,
    );
    expect(element.textContent).toContain(path);
    await click(element, "检查原命令回执");
    expect(element.textContent).toContain("原命令仍未知");
    const prompt = vi
      .spyOn(window, "prompt")
      .mockReturnValueOnce(id)
      .mockReturnValueOnce(
        "Confirmed original durable policy with independent evidence",
      );
    await click(element, "已查实原目标");
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(
      calls.find((c) => c.path === "/v1/admin/commands/review")?.body,
    ).toEqual({
      key,
      path,
      evidenceTargetId: id,
      reason: "Confirmed original durable policy with independent evidence",
    });
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(
      ["/v1/admin/commands/review"],
    );
    expect(element.textContent).toContain("原命令真实状态未被改写");
    expect(sessionStorage.getItem(`hitchlet.management.pending.${id}`)).toBe(
      "[]",
    );
    expect(sessionStorage.getItem(`hitchlet.management.requests.${id}`)).toBe(
      "[]",
    );
  });
  it("does not overlap slow snapshot reads and labels a failed refresh as history", async () => {
    vi.useFakeTimers();
    let complete: ((value: string) => void) | undefined,
      reject = false;
    const load = vi.fn(() =>
      reject
        ? Promise.reject(new Error("offline"))
        : new Promise<string>((resolve) => {
            complete = resolve;
          }),
    );
    function Probe() {
      const snapshot = useManagementRead(load);
      return (
        <>
          <Observation at={snapshot.at} error={snapshot.error} />
          <span>{snapshot.data}</span>
        </>
      );
    }
    const element = document.createElement("div"),
      root = createRoot(element);
    roots.push(root);
    await act(async () => root.render(<Probe />));
    await act(async () => vi.advanceTimersByTime(30000));
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => complete!("last server state"));
    reject = true;
    await act(async () => vi.advanceTimersByTime(10000));
    expect(element.textContent).toContain("以下为历史观测");
    expect(element.textContent).toContain("last server state");
  });
});

describe("profile revocation GUI SDK chain", () => {
  it("selects historical revisions, previews without execution and sends the reviewed CAS/reason with an idempotency key", async () => {
    const old = "00000000-0000-4000-8000-000000000004",
      current = "00000000-0000-4000-8000-000000000005";
    const calls: Array<{
      path: string;
      method: string;
      body: unknown;
      key: string | null;
    }> = [];
    const impact = {
      affectedTicketIds: [id],
      affectedValidationIds: [],
      affectedInfrastructureAllocationIds: [],
      canRevoke: true,
      disabledReasons: [],
    };
    const client = new HitchletClient("https://profiles.test", {
      auth: { kind: "bearer", token: "admin-fixture" },
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({
          path,
          method: init?.method ?? "GET",
          body,
          key: new Headers(init?.headers).get("Idempotency-Key"),
        });
        const result = path.endsWith("/revisions")
          ? [
              {
                id: current,
                profileId: network,
                revision: 2,
                isCurrent: true,
                revokedAt: null,
              },
              {
                id: old,
                profileId: network,
                revision: 1,
                isCurrent: false,
                revokedAt: null,
              },
            ]
          : path.endsWith("/preview")
            ? impact
            : {
                ...impact,
                id: version,
                profileKind: "network",
                profileRevisionId: old,
                reason: "Incident review",
                createdAt: new Date().toISOString(),
                createdBy: id,
                operationId: current,
              };
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const refreshed = vi.fn();
    const { element } = await mount(
      <ProfileRevocation
        client={client}
        disabled={false}
        action={async (_label, work) => {
          await work("gui-original-revocation");
          return true;
        }}
        kind="network"
        profile={{ id: network, version: 2 }}
        onRevoked={refreshed}
      />,
    );
    const select = element.querySelector("select")!;
    expect([...select.options].map((o) => o.textContent).join(" ")).toContain(
      "历史",
    );
    await change(select, old);
    await change(element.querySelector("input")!, "Incident review");
    expect(
      [...element.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("预览吊销影响"),
      )!.disabled,
      element.innerHTML,
    ).toBe(false);
    await click(element, "预览吊销影响");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(calls.at(-1)!.path).toBe("/v1/admin/profile-grants/revoke/preview");
    expect(element.textContent).toContain("Ticket 1");
    expect(element.textContent).toContain(old);
    await click(element, "确认永久吊销");
    expect(
      calls.find((c) => c.path === "/v1/admin/profile-grants/revoke"),
    ).toMatchObject({
      method: "POST",
      key: "gui-original-revocation",
      body: {
        profileKind: "network",
        profileRevisionId: old,
        expectedProfileVersion: 2,
        reason: "Incident review",
      },
    });
    expect(refreshed).toHaveBeenCalledOnce();
  });
});

it("keeps guest OS separate from node placement and does not submit an unsupported environment", async () => {
  const acquire = vi.fn();
  let availability = "temporarily_unavailable";
  const bodies: Record<string, unknown>[] = [];
  const client = new HitchletClient("https://controller.test", {
    fetch: async (input, init) => {
      if (new URL(String(input)).pathname === "/v1/catalog")
        return Response.json(catalog);
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        observedAtMs: 2,
        capacityGuaranteed: false,
        availability,
        eligibleNodeIds: [],
        reasons: [
          availability === "unsupported"
            ? "environment_kind_unsupported"
            : "capacity_exhausted",
        ],
      });
    },
  });
  const { element } = await mount(
    <AuthorizedAcquire
      client={client}
      canOperate
      busy={false}
      blocked={false}
      onAcquire={acquire}
    />,
  );
  await change(
    element.querySelector<HTMLSelectElement>(
      'select[aria-label="客体操作系统"]',
    )!,
    "linux",
  );
  await click(element, "可行性预检");
  expect(bodies[0]).toMatchObject({ guestOs: "linux" });
  expect(bodies[0]).not.toHaveProperty("allowedNodeIds");
  await submit(element.querySelector("form")!);
  expect(acquire).toHaveBeenCalledOnce();
  availability = "unsupported";
  await click(element, "可行性预检");
  await submit(element.querySelector("form")!);
  expect(acquire).toHaveBeenCalledTimes(2);
  expect(element.textContent).toContain("当前没有对应环境能力");
});

it.each([403, 503])(
  "shows the actual preflight error and request reference (%s) while allowing authoritative submission",
  async (status) => {
    const acquire = vi.fn();
    const requestId = "00000000-0000-4000-8000-000000000099";
    const client = new HitchletClient("https://controller.test", {
      fetch: async (input) =>
        new URL(String(input)).pathname === "/v1/catalog"
          ? Response.json(catalog)
          : Response.json(
              {
                error: {
                  code: status === 403 ? "forbidden" : "admission_paused",
                  message: status === 403 ? "forbidden" : "admission_paused",
                  requestId,
                  retryable: status === 503,
                  details: {},
                },
              },
              { status },
            ),
    });
    const { element } = await mount(
      <AuthorizedAcquire
        client={client}
        canOperate
        busy={false}
        blocked={false}
        onAcquire={acquire}
      />,
    );
    await click(element, "可行性预检");
    expect(element.textContent).toContain(
      status === 403 ? "forbidden" : "admission_paused",
    );
    expect(element.textContent).toContain(requestId);
    expect(element.textContent).toContain(
      status === 403 ? "当前登录与授权" : "控制器维护与恢复状态",
    );
    expect(element.textContent).not.toContain("请核对镜像下限、配额、期限");
    await submit(element.querySelector("form")!);
    expect(acquire).toHaveBeenCalledOnce();
  },
);

it("submits an authorized request without a preview and retains the permission gate", async () => {
  const paths: string[] = [];
  const acquire = vi.fn();
  const client = new HitchletClient("https://controller.test", {
    fetch: async (input) => {
      paths.push(new URL(String(input)).pathname);
      return Response.json(catalog);
    },
  });
  const { element } = await mount(
    <AuthorizedAcquire
      client={client}
      canOperate
      busy={false}
      blocked={false}
      onAcquire={acquire}
    />,
  );
  await submit(element.querySelector("form")!);
  expect(acquire).toHaveBeenCalledOnce();
  expect(paths).toEqual(["/v1/catalog"]);
  const denied = await mount(
    <AuthorizedAcquire
      client={client}
      canOperate={false}
      busy={false}
      blocked={false}
      onAcquire={acquire}
    />,
  );
  await submit(denied.element.querySelector("form")!);
  expect(acquire).toHaveBeenCalledOnce();
});

it("identifies an invalid local resource field without reflecting the request or sending preview", async () => {
  const paths: string[] = [];
  const client = new HitchletClient("https://controller.test", {
    fetch: async (input) => {
      paths.push(new URL(String(input)).pathname);
      return Response.json(catalog);
    },
  });
  const { element } = await mount(
    <AuthorizedAcquire
      client={client}
      canOperate
      busy={false}
      blocked={false}
      onAcquire={vi.fn()}
    />,
  );
  await change(
    element.querySelector<HTMLInputElement>('input[type="number"]')!,
    "0",
  );
  await click(element, "可行性预检");
  expect(element.querySelector('[role="alert"]')?.textContent).toContain(
    "请检查CPU",
  );
  expect(paths).toEqual(["/v1/catalog"]);
});

it("keeps a slow optional preview editable and discards its obsolete result", async () => {
  let finish!: (response: Response) => void;
  const acquire = vi.fn();
  const client = new HitchletClient("https://controller.test", {
    fetch: async (input) =>
      new URL(String(input)).pathname === "/v1/catalog"
        ? Response.json(catalog)
        : new Promise<Response>((resolve) => {
            finish = resolve;
          }),
  });
  const { element } = await mount(
    <AuthorizedAcquire
      client={client}
      canOperate
      busy={false}
      blocked={false}
      onAcquire={acquire}
    />,
  );
  await click(element, "可行性预检");
  const cpu = element.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(cpu.disabled).toBe(false);
  expect(element.querySelector("fieldset")!.disabled).toBe(false);
  expect(
    element.querySelector<HTMLButtonElement>(".primary-button")!.disabled,
  ).toBe(false);
  await change(cpu, "750");
  await submit(element.querySelector("form")!);
  expect(acquire).toHaveBeenCalledWith(
    expect.objectContaining({
      resources: expect.objectContaining({ cpuMillis: 750 }),
    }),
  );
  await act(async () => {
    finish(
      Response.json({
        observedAtMs: 2,
        capacityGuaranteed: false,
        availability: "unsupported",
        eligibleNodeIds: [],
        reasons: ["obsolete-preview"],
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(element.textContent).not.toContain("obsolete-preview");
  expect(element.textContent).not.toContain("当前没有对应环境能力");
});

it("allows unrelated retries despite overview failure and eight unknown commands, retaining only the original intent", async () => {
  const ops = [version, network].map((opId) => ({
    id: opId,
    ticketId: null,
    nodeId: null,
    runtimeIdentityId: null,
    connectionRevisionId: null,
    kind: "allocation.cleanup",
    state: "failed",
    attemptCount: 2,
    version: 3,
    nextCheckAtMs: 1,
    updatedAtMs: 1,
    errorCode: "operation_pending",
    retryable: true,
    firstExecutionFailure: {
      provider: "docker",
      ...(opId === network
        ? {
            stage: "readiness",
            category: "process_exited",
            reasonCode: "container_process_exited",
            containerState: "exited",
            exitCode: 0,
            oomKilled: false,
          }
        : {
            stage: "manifest",
            category: "connection_refused",
            statusCode: 500,
          }),
      operationId: opId,
      observedAtMs: 1,
      attempt: 1,
      operation: "provision",
    },
  }));
  const saved = Array.from({ length: 8 }, (_, i) => ({
    kind: "management",
    idempotencyKey: `old-${i}`,
    method: "POST",
    path: "/v1/admin/policies",
    body: { name: `Old policy ${i}` },
  }));
  sessionStorage.setItem(
    `hitchlet.management.requests.${id}`,
    JSON.stringify(saved),
  );
  sessionStorage.setItem(
    `hitchlet.management.pending.${id}`,
    JSON.stringify(
      saved.map((c) => ({
        key: c.idempotencyKey,
        label: "Other unknown",
        page: "consumers",
        path: `POST ${c.path}`,
      })),
    ),
  );
  const writes: { path: string; key: string | null }[] = [];
  const client = new HitchletClient("https://controller.test", {
    auth: { kind: "cookie", csrfToken: "csrf" },
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/admin/overview")
        return Response.json(
          {
            error: {
              code: "storage_unavailable",
              message: "unavailable",
              requestId: id,
              details: {},
              retryable: true,
            },
          },
          { status: 503 },
        );
      if (path === "/v1/admin/operations") return Response.json(ops);
      if (path === "/v1/admin/tickets")
        return Response.json({ observedAtMs: 1, items: [], nextCursor: null });
      if (path.endsWith("/retry")) {
        writes.push({
          path,
          key: new Headers(init?.headers).get("Idempotency-Key"),
        });
        throw new TypeError("synthetic lost reply");
      }
      return Response.json([]);
    },
  });
  const { element } = await mount(
    <ManagementConsole
      client={client}
      principal={principal}
      onCredentialIssued={() => {}}
    />,
  );
  expect(element.textContent).toContain("storage_unavailable");
  await click(element, "Ticket 与操作");
  expect(element.textContent).toContain(
    "历史首错：manifest / connection_refused / HTTP 500；当前状态仍为 failed",
  );
  expect(element.textContent).toContain(
    "历史首错：readiness / process_exited / container_process_exited / exit 0 / OOM false；当前状态仍为 failed",
  );
  await change(
    [...element.querySelectorAll("label")]
      .find((l) => l.textContent?.startsWith("重试理由"))!
      .querySelector("input")!,
    "Retry original failed cleanup",
  );
  const buttons = [...element.querySelectorAll("button")].filter((b) =>
    b.textContent?.includes("重试已失败的原操作"),
  );
  expect(buttons).toHaveLength(2);
  expect(buttons[0]!.disabled, element.textContent ?? "").toBe(false);
  await act(async () => {
    buttons[0]!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(writes).toHaveLength(1);
  await act(async () => {
    buttons[0]!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(writes).toHaveLength(1);
  expect(element.textContent).toContain("同一对象的原意图尚未确认");
  await act(async () => {
    buttons[1]!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(writes).toHaveLength(2);
  expect(writes[0]!.path).not.toBe(writes[1]!.path);
  expect(
    JSON.parse(sessionStorage.getItem(`hitchlet.management.requests.${id}`)!),
  ).toHaveLength(10);
});

it("keeps unknown revoke intent on its original key without blocking another Ticket", async () => {
  const { saveManagementPrepared } = await import("./management-prepared.js");
  const writes: string[] = [];
  const client = new HitchletClient("https://controller.test", {
    auth: { kind: "cookie", csrfToken: "csrf" },
    onManagementPrepared: (c) => saveManagementPrepared(id, c),
    fetch: async (input) => {
      writes.push(new URL(String(input)).pathname);
      throw new TypeError("synthetic unknown write");
    },
  });
  const body = {
    expectedTicketVersion: 1,
    generation: null,
    reason: "Original authorized revoke",
  };
  await expect(
    client.admin.management.revoke(version, body, "original-revoke-key"),
  ).rejects.toMatchObject({ code: "NETWORK_RESULT_UNKNOWN" });
  await expect(
    client.admin.management.revoke(version, body, "replacement-key"),
  ).rejects.toMatchObject({ code: "MANAGEMENT_INTENT_PENDING" });
  await expect(
    client.admin.management.revoke(network, body, "different-ticket-key"),
  ).rejects.toMatchObject({ code: "NETWORK_RESULT_UNKNOWN" });
  expect(writes).toEqual([
    `/v1/tickets/${version}/revoke`,
    `/v1/tickets/${network}/revoke`,
  ]);
  await expect(
    client.admin.management.revoke(version, body, "original-revoke-key"),
  ).rejects.toMatchObject({ code: "NETWORK_RESULT_UNKNOWN" });
  expect(writes.at(-1)).toBe(`/v1/tickets/${version}/revoke`);
});

it("clears a rejected management command so the same intent can be retried without a stale pending barrier", async () => {
  let attempts = 0;
  const client = new HitchletClient("https://controller.test", {
    auth: { kind: "cookie", csrfToken: "csrf" },
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/admin/overview")
        return Response.json({
          observedAtMs: 1,
          phases: {},
          cleanupBlocked: 0,
          unknownOperations: 0,
          machines: [],
          initialization: {
            connections: 0,
            machines: 0,
            nodes: 0,
            publishedVersions: 0,
          },
        });
      if (path === "/v1/admin/consumers") return Response.json([consumer]);
      if (path === "/v1/admin/policies" && init?.method === "POST") {
        attempts += 1;
        if (attempts === 1)
          return Response.json(
            {
              error: {
                code: "conflict",
                message: "policy name exists",
                requestId: id,
                details: {},
                retryable: false,
              },
            },
            { status: 409 },
          );
        return Response.json({
          id,
          name: "New destroy policy",
          version: 1,
          updatedAtMs: 2,
        });
      }
      return Response.json([]);
    },
  });
  const { element } = await mount(
    <ManagementConsole
      client={client}
      principal={principal}
      onCredentialIssued={() => {}}
    />,
  );
  await click(element, "消费者与配额");
  const policyForm = element.querySelectorAll("form")[1]!;
  await change(policyForm.querySelector("input")!, "New destroy policy");
  await submit(policyForm);
  expect(attempts).toBe(1);
  expect(element.textContent).toContain("policy name exists");
  expect(sessionStorage.getItem(`hitchlet.management.requests.${id}`)).toBe(
    "[]",
  );
  expect(sessionStorage.getItem(`hitchlet.management.pending.${id}`)).toBe(
    "[]",
  );
  await submit(policyForm);
  expect(attempts).toBe(2);
  expect(element.textContent).toContain("已由服务端确认");
});

it("clears a deterministic recovery rejection instead of leaving the original command pending", async () => {
  const key = "resume-rejected";
  sessionStorage.setItem(
    `hitchlet.management.pending.${id}`,
    JSON.stringify([
      {
        key,
        label: "Rejected policy",
        page: "consumers",
        path: "POST /v1/admin/policies",
      },
    ]),
  );
  sessionStorage.setItem(
    `hitchlet.management.requests.${id}`,
    JSON.stringify([
      {
        kind: "management",
        idempotencyKey: key,
        method: "POST",
        path: "/v1/admin/policies",
        body: { name: "Rejected policy" },
      },
    ]),
  );
  const client = new HitchletClient("https://controller.test", {
    auth: { kind: "cookie", csrfToken: "csrf" },
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/admin/overview")
        return Response.json({
          observedAtMs: 1,
          phases: {},
          cleanupBlocked: 0,
          unknownOperations: 0,
          machines: [],
          initialization: {
            connections: 0,
            machines: 0,
            nodes: 0,
            publishedVersions: 0,
          },
        });
      if (path === "/v1/admin/policies")
        return Response.json(
          {
            error: {
              code: "conflict",
              message: "rejected original policy",
              requestId: id,
              details: {},
              retryable: false,
            },
          },
          { status: 409 },
        );
      return Response.json([]);
    },
  });
  const { element } = await mount(
    <ManagementConsole
      client={client}
      principal={principal}
      onCredentialIssued={() => {}}
    />,
  );
  await click(element, "按保存的原请求恢复");
  expect(element.textContent).toContain("rejected original policy");
  expect(sessionStorage.getItem(`hitchlet.management.requests.${id}`)).toBe(
    "[]",
  );
  expect(sessionStorage.getItem(`hitchlet.management.pending.${id}`)).toBe(
    "[]",
  );
});

it("keeps an unconfirmed recovery command pending when its replay is unauthorized", async () => {
  const key = "resume-unauthorized";
  const saved = [
    {
      kind: "management",
      idempotencyKey: key,
      method: "POST",
      path: "/v1/admin/policies",
      body: { name: "Unauthorized policy" },
    },
  ];
  sessionStorage.setItem(
    `hitchlet.management.pending.${id}`,
    JSON.stringify([
      {
        key,
        label: "Unauthorized policy",
        page: "consumers",
        path: "POST /v1/admin/policies",
      },
    ]),
  );
  sessionStorage.setItem(
    `hitchlet.management.requests.${id}`,
    JSON.stringify(saved),
  );
  const client = new HitchletClient("https://controller.test", {
    auth: { kind: "cookie", csrfToken: "csrf" },
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/admin/overview")
        return Response.json({
          observedAtMs: 1,
          phases: {},
          cleanupBlocked: 0,
          unknownOperations: 0,
          machines: [],
          initialization: {
            connections: 0,
            machines: 0,
            nodes: 0,
            publishedVersions: 0,
          },
        });
      if (path === "/v1/admin/policies")
        return Response.json(
          {
            error: {
              code: "unauthenticated",
              message: "expired",
              requestId: id,
              details: {},
              retryable: false,
            },
          },
          { status: 401 },
        );
      return Response.json([]);
    },
  });
  const onUnauthorized = vi.fn();
  const { element } = await mount(
    <ManagementConsole
      client={client}
      principal={principal}
      onCredentialIssued={() => {}}
      onUnauthorized={onUnauthorized}
    />,
  );
  await click(element, "按保存的原请求恢复");
  expect(onUnauthorized).toHaveBeenCalledOnce();
  expect(
    JSON.parse(
      sessionStorage.getItem(`hitchlet.management.requests.${id}`) ?? "[]",
    ),
  ).toEqual(saved);
  expect(
    JSON.parse(
      sessionStorage.getItem(`hitchlet.management.pending.${id}`) ?? "[]",
    ),
  ).toHaveLength(1);
});

it("reports an expired session when consumer setup or its writes receive 401", async () => {
  const onUnauthorized = vi.fn();
  const read = new HitchletClient("https://controller.test", {
    fetch: async () =>
      Response.json(
        {
          error: {
            code: "unauthenticated",
            message: "expired",
            requestId: id,
            details: {},
            retryable: false,
          },
        },
        { status: 401 },
      ),
  });
  await mount(
    <ConsumerSetup
      client={read}
      principal={principal}
      disabled={false}
      action={async (_label, work) => {
        await work(id);
        return true;
      }}
      onCredentialIssued={() => {}}
      onUnauthorized={onUnauthorized}
    />,
  );
  expect(onUnauthorized).toHaveBeenCalledOnce();
  expect(onUnauthorized.mock.calls[0]?.[0]).toMatchObject({ statusCode: 401 });

  const writeUnauthorized = vi.fn();
  const client = new HitchletClient("https://controller.test", {
    auth: { kind: "cookie", csrfToken: "csrf" },
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/admin/overview")
        return Response.json({
          observedAtMs: 1,
          phases: {},
          cleanupBlocked: 0,
          unknownOperations: 0,
          machines: [],
          initialization: {
            connections: 0,
            machines: 0,
            nodes: 0,
            publishedVersions: 0,
          },
        });
      if (path === "/v1/admin/consumers") return Response.json([consumer]);
      if (path === "/v1/admin/policies" && init?.method === "POST")
        return Response.json(
          {
            error: {
              code: "unauthenticated",
              message: "expired",
              requestId: id,
              details: {},
              retryable: false,
            },
          },
          { status: 401 },
        );
      return Response.json([]);
    },
  });
  const { element } = await mount(
    <ManagementConsole
      client={client}
      principal={principal}
      onCredentialIssued={() => {}}
      onUnauthorized={writeUnauthorized}
    />,
  );
  await click(element, "消费者与配额");
  const policyForm = element.querySelectorAll("form")[1]!;
  await change(policyForm.querySelector("input")!, "Expired policy");
  await submit(policyForm);
  expect(writeUnauthorized).toHaveBeenCalledOnce();
});

it("keeps the saved controller address visible without depending on a follow-up read", async () => {
  const client = new HitchletClient("https://controller.test");
  const read = vi
    .spyOn(client.admin.inventory, "controllerAddress")
    .mockResolvedValue({
      origin: "https://old.example.com",
      deploymentOrigin: "https://deploy.example.com",
    });
  const save = vi
    .spyOn(client.admin.inventory, "saveControllerAddress")
    .mockResolvedValue({
      origin: "https://new.example.com",
      deploymentOrigin: "https://deploy.example.com",
    });
  const { element } = await mount(
    <ControllerAddressSettings
      client={client}
      disabled={false}
      onUnauthorized={vi.fn()}
    />,
  );
  const field = element.querySelector<HTMLInputElement>(
    'input[name="controller-origin"]',
  )!;
  await change(field, "new.example.com");
  await submit(element.querySelector("form")!);
  expect(save).toHaveBeenCalledWith("https://new.example.com");
  expect(field.value).toBe("https://new.example.com");
  expect(element.textContent).toContain("已保存");
  expect(read).toHaveBeenCalledTimes(1);
});

it("reconnects events with the last event cursor and reports an expired event stream", async () => {
  vi.useFakeTimers();
  const client = new HitchletClient("https://events.test");
  const cursors: string[] = [];
  let call = 0;
  let finishFirst!: () => void;
  const firstStream = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  const watch = vi
    .spyOn(client, "watchEvents")
    .mockImplementation(async (after, _signal, onEvent, onConnected) => {
      cursors.push(after);
      call += 1;
      if (call === 1) {
        onConnected?.();
        onEvent({
          id: "7",
        } as unknown as Parameters<
          Parameters<HitchletClient["watchEvents"]>[2]
        >[0]);
        await firstStream;
        return;
      }
      throw new ComputeClientError({
        code: "unauthenticated",
        message: "expired",
        statusCode: 401,
      });
    });
  const refresh = vi.fn();
  const onUnauthorized = vi.fn();
  const element = document.createElement("div");
  const root = createRoot(element);
  roots.push(root);
  await act(async () => {
    root.render(
      <EventUpdates
        client={client}
        onRefresh={refresh}
        onUnauthorized={onUnauthorized}
      />,
    );
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(cursors).toEqual(["0"]);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(element.textContent).toContain("事件通知已连接");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(refresh).toHaveBeenCalledTimes(2);
  await act(async () => {
    finishFirst();
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(watch).toHaveBeenCalledTimes(2);
  expect(cursors).toEqual(["0", "7"]);
  expect(onUnauthorized).toHaveBeenCalledOnce();
  expect(onUnauthorized.mock.calls[0]?.[0]).toMatchObject({ statusCode: 401 });
});

it.each(["network mismatch", "process exit", "no failure"])(
  "shows the current validation state and safe historical evidence (%s)",
  async (scenario) => {
    const hasFailure = scenario !== "no failure";
    const processExit = scenario === "process exit";
    const state = hasFailure ? "failed" : "succeeded";
    let safe = true;
    const client = new HitchletClient("https://controller.test", {
      fetch: async () =>
        Response.json({
          id: version,
          imageArtifactId: id,
          nodeId: network,
          requestedByConsumerId: id,
          reportId: version,
          acceptedContract: {},
          state,
          testOutcome: hasFailure ? "failed" : "passed",
          cleanupStatus: "complete",
          scope: {},
          checks: hasFailure
            ? {
                firstExecutionFailure: {
                  provider: "docker",
                  stage: processExit ? "readiness" : "container_create",
                  category: processExit
                    ? "process_exited"
                    : "configuration_mismatch",
                  reasonCode: safe
                    ? processExit
                      ? "container_process_exited"
                      : "container_network_id_mismatch"
                    : "PRIVATE_DIAGNOSTIC_BODY",
                  ...(processExit
                    ? {
                        containerState: "exited",
                        exitCode: 1,
                        oomKilled: false,
                      }
                    : {}),
                  operationId: id,
                  observedAtMs: 1,
                  attempt: 1,
                  operation: "provision",
                },
              }
            : {},
          deadlineMs: 10000,
          finishedAtMs: 1,
          evidenceExpiresAtMs: null,
          version: 2,
          createdAtMs: 1,
          updatedAtMs: 2,
        }),
    });
    const { element } = await mount(
      <ValidationEvidence client={client} id={version} />,
    );
    await click(element, "检查原验证报告与截止");
    expect(element.textContent).toContain(`当前状态 ${state}`);
    expect(element.textContent).toContain("cleanup complete");
    if (!hasFailure) {
      expect(element.textContent).not.toContain("历史首错");
      return;
    }
    expect(element.textContent).toContain(
      processExit
        ? "历史首错：readiness / process_exited / container_process_exited / exit 1 / OOM false"
        : "历史首错：container_create / configuration_mismatch / container_network_id_mismatch",
    );
    expect(element.textContent).toContain(`operation ${id}`);
    expect(element.textContent).not.toContain("HTTP 200");
    safe = false;
    await click(element, "检查原验证报告与截止");
    expect(element.textContent).not.toContain("PRIVATE_DIAGNOSTIC_BODY");
    expect(element.textContent).not.toContain("历史首错");
    expect(element.textContent).toContain("当前状态 failed");
  },
);

it("submits a host-scoped container without choosing a node, then links the original Ticket after refresh", async () => {
  const machineId = "00000000-0000-4000-8000-000000000004";
  const ticketId = "00000000-0000-4000-8000-000000000005";
  const submitted: Array<{ url: string; body: unknown }> = [];
  const base = `/v1/machines/${machineId}`;
  let operation = {};
  let hasOperation = false;
  let ready = false;
  const client = new HitchletClient("http://localhost:14301", {
    auth: { kind: "cookie", csrfToken: "csrf" },
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === base + "/engine-deployment")
        return Response.json({ available: true, operation: null });
      if (path === base + "/engine-environments")
        return Response.json(
          hasOperation
            ? [
                {
                  ...operation,
                  ...(ready ? { phase: "ticket_submitted", ticketId } : {}),
                },
              ]
            : [],
        );
      if (
        path.startsWith(base + "/engine-environments/") &&
        init?.method === "PUT"
      ) {
        submitted.push({ url: path, body: JSON.parse(String(init.body)) });
        operation = {
          id: path.split("/").at(-1),
          machineId,
          clientRef: null,
          phase: "waiting_for_engine",
          nodeId: null,
          ticketId: null,
          issue: null,
        };
        hasOperation = true;
        return Response.json(operation, { status: 202 });
      }
      if (path.endsWith("/catalog")) return Response.json(catalog);
      throw new Error(path);
    },
  });
  const navigate = vi.fn();
  const panel = () => (
    <EngineEnvironmentPanel
      client={client}
      machineId={machineId}
      architecture="arm64"
      connected
      navigate={navigate}
      onEngineRegistered={() => undefined}
    />
  );
  const { element } = await mount(panel());
  await click(element, "创建 Docker 容器");
  expect(element.textContent).not.toContain("Node / Machine");
  expect(element.textContent).not.toContain("可行性预检");
  await submit(element.querySelector("form")!);
  expect(submitted).toEqual([
    {
      url: expect.stringMatching(
        new RegExp(`${base}/engine-environments/[a-f0-9-]{36}$`),
      ),
      body: expect.objectContaining({
        kind: "container",
        image: { versionId: version },
        networkProfileId: network,
      }),
    },
  ]);
  expect(submitted[0]?.body).not.toHaveProperty("allowedNodeIds");
  expect(element.textContent).toContain("正在安装或接入 Docker Engine");
  ready = true;
  const refreshed = await mount(panel());
  const link = refreshed.element.querySelector<HTMLAnchorElement>("a");
  expect(link?.textContent).toBe("查看票据");
  expect(link?.getAttribute("href")).toContain(ticketId);
});
