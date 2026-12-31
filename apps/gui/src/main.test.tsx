// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "./App.js";
import { LoginPanel } from "./Panels.js";
import { ComputeClientError, HitchletClient } from "@hitchlet/sdk";
import type {
  AuthenticatedPrincipal,
  AuthorizedCatalog,
  DeviceDialAddress,
  EnvironmentView,
  TicketView,
} from "@hitchlet/sdk";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const ids = {
  consumer: "00000000-0000-4000-8000-000000000001",
  image: "00000000-0000-4000-8000-000000000002",
  network: "00000000-0000-4000-8000-000000000003",
  machine: "00000000-0000-4000-8000-000000000004",
  node: "00000000-0000-4000-8000-000000000005",
  ticket: "00000000-0000-4000-8000-000000000006",
  lease: "00000000-0000-4000-8000-000000000007",
  artifact: "00000000-0000-4000-8000-000000000009",
  environment: "00000000-0000-4000-8000-000000000010",
};
const at = "2026-10-19T00:00:00.000Z";
const amounts = { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 };
const principal: AuthenticatedPrincipal = {
  consumerId: ids.consumer,
  role: "consumer",
  scopes: ["tickets:read", "tickets:write"],
  source: "session",
};
function ticket(
  phase: "queued" | "ready" | "releasing" | "released" = "ready",
  claimedAt: string | null = at,
  renewalPending: TicketView["renewalPending"] = null,
  networkMode?: TicketView["networkMode"],
) {
  return {
    id: ids.ticket,
    environmentId: phase === "queued" ? null : ids.environment,
    ...(networkMode ? { networkMode } : {}),
    consumerId: ids.consumer,
    phase,
    version: phase === "ready" ? 1 : 2,
    pinnedImageVersionId: ids.image,
    terminalReason: phase === "released" ? "consumer_release" : null,
    cleanupStatus:
      phase === "released"
        ? "complete"
        : phase === "releasing"
          ? "running"
          : "not_needed",
    createdAt: at,
    updatedAt: at,
    readyAt: at,
    releasedAt: phase === "released" ? at : null,
    acceptedRequest: {
      image: { versionId: ids.image },
      resources: {
        request: amounts,
        limit: amounts,
        scratchEnforcement: "best_effort",
        isolation: "shared_kernel",
        accelerators: [],
      },
      networkProfileId: ids.network,
      kind: "container",
      allowedArchitectures: ["amd64"],
      allowedProviders: ["docker"],
      locality: "local_only",
      siteIds: ["lab"],
      requiredLabels: {},
      requiredCapabilities: [],
      storage: [],
      access: { protocol: "ssh" },
      lease: {
        requestedSeconds: 900,
        maximumLifetimeSeconds: 86400,
        queueTimeoutSeconds: 1800,
        provisioningTimeoutSeconds: 1200,
        expiryPolicyId: ids.network,
        maximumTtlSeconds: 900,
      },
      labels: {},
    },
    pinnedProfileRevisions: {
      networkProfileRevisionId: ids.network,
      storageProfileRevisionIds: [],
    },
    queueDeadline: "2026-10-19T00:30:00.000Z",
    provisioningDeadline: null,
    lease:
      phase === "queued"
        ? null
        : {
            id: ids.lease,
            generation: 1,
            version: phase === "ready" ? 1 : 2,
            state: "active",
            claimBy: at,
            claimedAt,
            expiresAt: "2026-10-19T01:00:00.000Z",
            renewUntil: "2026-10-20T00:00:00.000Z",
            revokedAt: null,
          },
    placement:
      phase === "queued"
        ? null
        : {
            machineId: ids.machine,
            nodeId: ids.node,
            provider: "docker",
            architecture: "amd64",
            imageArtifactId: ids.artifact,
          },
    health: { state: "healthy", observedAt: at, reasonCodes: [] },
    scheduling: {
      checkedAt: at,
      reasonCodes: [],
      matchingNodeCount: 1,
      nextCheckAt: null,
    },
    renewalPending,
    cleanupBlockedResources: [],
  };
}

function response(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function publicTicket(value: ReturnType<typeof ticket>) {
  const ready = value.phase === "ready" && !!value.lease?.claimedAt;
  const status = ready
    ? "ready"
    : value.phase === "releasing"
      ? "closing"
      : value.phase === "released"
        ? "closed"
        : "pending";
  return {
    ...value,
    status,
    ...(status === "pending"
      ? { progress: value.phase === "queued" ? "queued" : "preparing" }
      : {}),
    expiresAt: ready ? value.lease?.expiresAt : null,
  };
}

function harness(
  options: {
    initialTicket?: boolean;
    windowsConsole?: boolean;
    initialPhase?: "ready" | "queued";
    initiallyAuthenticated?: boolean;
    catalogTarget?: boolean;
    vmImage?: boolean;
    alsoContainer?: boolean;
    guestNetworking?: "arm64" | "amd64";
    imageArchitecture?: "arm64" | "amd64";
    vmOs?: "linux" | "windows" | "macos";
    macosNetworking?: boolean;
    directory?: boolean;
    profileProject?: AuthorizedCatalog["networks"][number]["project"];
    projects?: "empty" | "shared" | "legacy" | "bridge";
    beforeLogout?: () => Promise<void>;
    beforeMe?: () => Promise<void>;
    networkMode?: TicketView["networkMode"];
    claimedAt?: string | null;
    prepared?: unknown;
    authPrincipal?: AuthenticatedPrincipal;
    renewalPending?: TicketView["renewalPending"];
    accessFingerprint?: string | null;
    beforeAccess?: () => Promise<void>;
    otherTicketId?: string;
    recoveryState?: "ready" | "recovering" | "unavailable";
    malformedEndResponse?: boolean;
  } = {},
) {
  const imageArchitecture =
    options.imageArchitecture ?? options.guestNetworking ?? "amd64";
  let authPrincipal = options.authPrincipal ?? principal;
  let authenticated = options.initiallyAuthenticated ?? false;
  let force401 = false;
  let currentTicket = options.initialTicket
    ? ticket(
        options.initialPhase ?? "ready",
        options.claimedAt === undefined ? at : options.claimedAt,
        options.renewalPending ?? null,
        options.networkMode,
      )
    : ticket("ready", at, options.renewalPending ?? null);
  let releasingPolls = 0;
  const calls: {
    url: string;
    method: string;
    headers: Headers;
    body: string | null;
    preparedAtSend?: string | null;
  }[] = [];
  const streams: {
    consumerId: string;
    signal: AbortSignal;
    closed: boolean;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }[] = [];
  if (options.prepared)
    sessionStorage.setItem(
      `${"hitchlet.prepared.v1."}${ids.consumer}`,
      JSON.stringify([options.prepared]),
    );
  const fetcher: typeof fetch = vi.fn(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const entry: {
      url: string;
      method: string;
      headers: Headers;
      body: string | null;
      preparedAtSend?: string | null;
    } = {
      url: url.pathname + url.search,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(entry);
    if (url.pathname === "/healthz")
      return response({
        status: "ok",
        executionMode: "simulator",
        recoveryState: options.recoveryState ?? "ready",
      });
    if (url.pathname === "/v1/auth/me") {
      await options.beforeMe?.();
      return authenticated
        ? response(authPrincipal)
        : response(
            {
              error: {
                code: "unauthenticated",
                message: "Login required",
                details: {},
                retryable: false,
                requestId: "test",
              },
            },
            401,
          );
    }
    if (url.pathname === "/v1/auth/session" && init?.method === "DELETE") {
      await options.beforeLogout?.();
      authenticated = false;
      document.cookie = "hitchlet_csrf=; Max-Age=0; path=/";
      return response(undefined, 204);
    }
    if (!authenticated)
      return response(
        {
          error: {
            code: "unauthenticated",
            message: "Login required",
            details: {},
            retryable: false,
            requestId: "test",
          },
        },
        401,
      );
    if (force401)
      return response(
        {
          error: {
            code: "unauthenticated",
            message: "Expired",
            details: {},
            retryable: false,
            requestId: "test",
          },
        },
        401,
      );
    if (url.pathname === "/v1/events/stream") {
      const signal = init!.signal!,
        consumerId = authPrincipal.consumerId;
      let stream: (typeof streams)[number];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = { consumerId, signal, closed: false, controller };
            streams.push(stream);
            signal.addEventListener(
              "abort",
              () => {
                if (!stream.closed) {
                  stream.closed = true;
                  controller.close();
                }
              },
              { once: true },
            );
          },
          cancel() {
            stream.closed = true;
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    if (url.pathname === "/v1/admin/overview")
      return response({
        observedAtMs: Date.now(),
        phases: { queued: calls.length },
        cleanupBlocked: 0,
        unknownOperations: 0,
        machines: [],
        initialization: {
          connections: 0,
          machines: 0,
          nodes: 0,
          publishedVersions: 1,
        },
      });
    if (
      url.pathname === "/v1/admin/commands" ||
      url.pathname === "/v1/admin/operations"
    )
      return response([]);
    if (url.pathname === "/v1/admin/tickets")
      return response({
        observedAtMs: Date.now(),
        items: [],
        nextCursor: null,
      });
    if (url.pathname === "/v1/catalog")
      return response({
        observedAtMs: Date.now(),
        quota: {
          maxQueuedTickets: 10,
          maxActiveTickets: 2,
          maxLeaseTtlSeconds: 1800,
          maxLifetimeSeconds: 86400,
          maxResources: { cpuMillis: 3000, memoryMiB: 4096, scratchMiB: 8192 },
          defaultExpiryPolicyId: ids.image,
        },
        versions: [
          {
            id: ids.image,
            imageId: ids.image,
            imageName: "开发镜像",
            version: "v1",
            architectures: [imageArchitecture],
            platforms: [
              ...(options.alsoContainer
                ? [
                    {
                      kind: "container",
                      architecture: imageArchitecture,
                      guestOs: "linux",
                      artifactId: ids.machine,
                      digest: "sha256:" + "b".repeat(64),
                      minimumResources: amounts,
                    },
                  ]
                : []),
              {
                kind: options.vmImage ? "vm" : "container",
                architecture: imageArchitecture,
                guestOs: options.vmOs ?? "linux",
                artifactId: ids.artifact,
                digest: "sha256:" + "a".repeat(64),
                minimumResources: {
                  cpuMillis: 1000,
                  memoryMiB: 2048,
                  scratchMiB: 2048,
                },
              },
            ],
          },
        ],
        ...(options.profileProject && { defaultNetworkProfileId: ids.network }),
        networks: [
          ...(options.profileProject
            ? [
                {
                  id: ids.machine,
                  name: "A different profile",
                  project: {
                    services: true,
                    linuxVm: true,
                    designatedExit: false,
                  },
                  revisionId: ids.machine,
                  revision: 1,
                },
              ]
            : []),
          {
            id: ids.network,
            name: "授权测试网络",
            ...(options.profileProject && { project: options.profileProject }),
            revisionId: ids.network,
            revision: 1,
          },
        ],
        ...(options.directory ? { projectServices: true } : {}),
        ...(options.guestNetworking && !options.macosNetworking
          ? { linuxVmNetworkNodes: [ids.node] }
          : {}),
        ...(options.macosNetworking ? { macosVmNetworkNodes: [ids.node] } : {}),
        ...(options.projects
          ? {
              managedNetworks:
                options.projects === "empty"
                  ? []
                  : [
                      {
                        id: ids.artifact,
                        name: "Team",
                        lifetime:
                          options.projects === "legacy"
                            ? "persistent"
                            : "while_in_use",
                        state: "open",
                        ...(options.projects === "bridge"
                          ? { containerOnly: true, shareable: true }
                          : {}),
                        ...(options.directory &&
                          currentTicket.phase === "ready" && {
                            directory: {
                              developer: "pending",
                              members: [
                                {
                                  hostname: "w-workspace.team.test",
                                  own: true,
                                  services: [
                                    {
                                      protocol: "http",
                                      port: 8080,
                                      alias: "api",
                                    },
                                  ],
                                },
                              ],
                            },
                          }),
                        ...(options.projects === "shared"
                          ? { shareable: true }
                          : {}),
                      },
                    ],
            }
          : {}),
        nodes: options.catalogTarget
          ? [
              {
                id: ids.node,
                name: options.guestNetworking ? "Linux VM" : "Docker Engine",
                machineId: ids.machine,
                machineName: "Ubuntu",
                architecture: options.guestNetworking ?? "amd64",
                admission: "enabled",
                health: "healthy",
                version: 1,
              },
            ]
          : [],
        storage: [],
      });
    if (url.pathname === "/v1/catalog/preview")
      return response({
        observedAtMs: Date.now(),
        capacityGuaranteed: false,
        eligibleNodeIds: [],
        reasons: ["preview only"],
      });
    if (url.pathname === "/v1/images")
      return response({
        items: [
          { id: ids.image, name: "开发镜像", description: "固定测试镜像" },
        ],
        nextCursor: null,
      });
    if (url.pathname === "/v1/image-versions/" + ids.image)
      return response({
        id: ids.image,
        imageId: ids.image,
        version: "v1",
        status: "published",
        minimumResources: amounts,
        artifacts: [
          {
            id: ids.artifact,
            provider: "docker",
            kind: "container",
            architecture: "amd64",
            guestOs: "linux",
            digest: "sha256:" + "a".repeat(64),
            accessProtocols: ["ssh"],
          },
        ],
      });
    if (url.pathname === "/v1/tickets" && init?.method !== "POST") {
      const items = options.initialTicket
        ? [
            {
              id: ids.ticket,
              consumerId: ids.consumer,
              phase: currentTicket.phase,
              status: publicTicket(currentTicket).status,
              version: 1,
              pinnedImageVersionId: ids.image,
              terminalReason: currentTicket.terminalReason,
              cleanupStatus: currentTicket.cleanupStatus,
              createdAt: at,
              updatedAt: at,
              readyAt: at,
              releasedAt: currentTicket.releasedAt,
            },
          ]
        : [];
      return response({ items, nextCursor: null });
    }
    if (
      url.pathname === "/v1/environments" ||
      url.pathname === `/v1/environments/${ids.environment}`
    ) {
      const environment: EnvironmentView = {
        id: ids.environment,
        name: "测试容器",
        kind: "tenant",
        environmentType: "container",
        ticketId: ids.ticket,
        ticketConsumerId: authPrincipal.consumerId,
        ticketPhase: currentTicket.phase,
        parentEnvironmentId: null,
        machineId: ids.machine,
        nodeId: ids.node,
        poolId: null,
        runtimeId: null,
        provider: "docker",
        architecture: "amd64",
        guestOs: "linux",
        generation: 1,
        desiredState: currentTicket.phase === "released" ? "absent" : "present",
        observedState:
          currentTicket.phase === "released" ? "absent" : "running",
        cleanupStatus:
          currentTicket.phase === "released" ? "complete" : "pending",
        drainRequested: false,
        createdAt: at,
        updatedAt: at,
        lease: null,
        resources: null,
        networkMode: null,
        latestOperation: null,
        storage: [{ mountPath: "/workspace", mode: "read_write" }],
      };
      if (options.windowsConsole) {
        Object.assign(environment, {
          environmentType: "vm",
          provider: "hyperv",
          guestOs: "windows",
          lease: currentTicket.lease,
        });
      }
      if (url.pathname !== "/v1/environments") {
        return response(environment);
      }
      return response({
        items: options.initialTicket ? [environment] : [],
        nextCursor: null,
      });
    }
    if (url.pathname === "/v1/tickets" && init?.method === "POST") {
      entry.preparedAtSend = sessionStorage.getItem(
        `hitchlet.prepared.v1.${ids.consumer}`,
      );
      currentTicket = ticket("queued", null);
      return response(
        {
          ticket: publicTicket(currentTicket),
          idempotencyKey: headers.get("Idempotency-Key"),
        },
        202,
      );
    }
    if (
      url.pathname === `/v1/tickets/${ids.ticket}` &&
      init?.method === "PATCH"
    ) {
      expect(JSON.parse(String(init.body))).toEqual({ desiredState: "closed" });
      const queued = currentTicket.phase === "queued";
      currentTicket = ticket(queued ? "released" : "releasing", at);
      if (options.malformedEndResponse)
        return new Response("{", {
          status: 202,
          headers: { "Content-Type": "application/json" },
        });
      return response(publicTicket(currentTicket), queued ? 200 : 202);
    }
    if (
      url.pathname === `/v1/tickets/${ids.ticket}` &&
      init?.method === "GET"
    ) {
      if (currentTicket.phase === "releasing" && releasingPolls++ > 0)
        currentTicket = ticket("released", at);
      const detail = publicTicket(currentTicket);
      if (options.projects === "legacy" || options.projects === "shared")
        return response({
          ...detail,
          acceptedRequest: {
            ...detail.acceptedRequest,
            managedNetwork: { networkId: ids.artifact },
          },
        });
      return response(detail);
    }
    if (
      options.otherTicketId &&
      url.pathname === `/v1/tickets/${options.otherTicketId}`
    ) {
      return response(
        publicTicket({
          ...currentTicket,
          id: options.otherTicketId,
          environmentId: null,
        }),
      );
    }
    if (url.pathname.endsWith("/access") && init?.method === "POST") {
      await options.beforeAccess?.();
      return response({
        ticketId: url.pathname.split("/")[3],
        leaseId: ids.lease,
        leaseVersion: 2,
        generation: 1,
        access: {
          protocol: "ssh",
          host: "simulator.invalid",
          port: 2222,
          username: "guest",
          hostKeyFingerprint:
            options.accessFingerprint === undefined
              ? "SHA256:fixtureHostKeyFingerprint"
              : options.accessFingerprint,
          expiresAt: "2026-10-19T00:10:00.000Z",
        },
        authentication: {
          kind: "ephemeral_password",
          password: "short-secret",
        },
      });
    }
    return response(
      {
        error: {
          code: "not_found",
          message: "Not found",
          details: {},
          retryable: false,
          requestId: "test",
        },
      },
      404,
    );
  });
  return {
    client: new HitchletClient("http://localhost", {
      fetch: fetcher,
      auth: { kind: "cookie", csrfToken: () => "csrf-token" },
    }),
    calls,
    fetcher,
    streams,
    completeLogin: async () => {
      const callbackTarget =
        location.pathname + location.search + location.hash;
      await act(async () => {
        authenticated = true;
        document.cookie = `hitchlet_csrf=${crypto.randomUUID()}; path=/`;
        window.dispatchEvent(new Event("focus"));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (
        callbackTarget !== "/" &&
        callbackTarget !== location.pathname + location.search + location.hash
      )
        await act(async () => {
          history.replaceState(null, "", callbackTarget);
          window.dispatchEvent(new PopStateEvent("popstate"));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
    },
    deliverTicket: () => {
      currentTicket = { ...ticket(), version: currentTicket.version + 1 };
    },
    nextPrincipal: (value: AuthenticatedPrincipal) => {
      authPrincipal = value;
    },
    expire: () => {
      force401 = true;
    },
  };
}

const roots: Root[] = [];
async function mount(
  client: HitchletClient,
  href = "/tickets",
  replaceSignIn = vi.fn(),
) {
  window.history.replaceState(null, "", href);
  const element = document.createElement("div");
  const root = createRoot(element);
  roots.push(root);
  await act(async () => {
    root.render(<App client={client} replaceSignIn={replaceSignIn} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return element;
}
async function click(element: Element, text: string) {
  const button = [...element.querySelectorAll<HTMLElement>("button,a")].find(
    (item) => item.textContent?.includes(text),
  );
  if (!button) throw new Error(`Button not found: ${text}`);
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
async function enter(element: Element, label: string, value: string) {
  const input = [...element.querySelectorAll("input")].find(
    (item) =>
      item.getAttribute("placeholder") === label ||
      item.getAttribute("aria-label") === label,
  );
  if (!input) throw new Error(`Input not found: ${label}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function submit(element: Element, selector: string) {
  const form = element.querySelector(selector);
  if (!form) throw new Error(`Form not found: ${selector}`);
  await act(async () => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(async () => {
  await act(async () => {
    roots.splice(0).forEach((root) => root.unmount());
  });
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  document.cookie = "hitchlet_csrf=; Max-Age=0; path=/";
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("consumer console", () => {
  it("distinguishes session loading from empty data and errors", async () => {
    const element = document.createElement("div");
    const root = createRoot(element);
    roots.push(root);
    await act(async () => {
      root.render(<LoginPanel loading href="" error="" notice="" />);
    });
    expect(element.textContent).toContain("正在连接登录服务");
    expect(element.textContent).not.toContain("连接不可用");
    expect(element.textContent).not.toContain("还没有环境");
    expect(element.querySelector("input")).toBeNull();
  });

  it("opens the renter's Ticket list and preserves an application draft across navigation", async () => {
    const h = harness();
    const element = await mount(h.client, "/");
    await h.completeLogin();
    const nav = element.querySelector("nav[aria-label='主导航']")!;
    const active = () => nav.querySelector("[aria-current=page]")?.textContent;
    expect(
      [...nav.querySelectorAll("a")].map((link) => link.textContent),
    ).toEqual(["我的 Ticket", "我的存储", "远程"]);
    expect(active()).toBe("我的 Ticket");
    expect(location.pathname).toBe("/tickets");
    expect(element.querySelector("[aria-label='Ticket 列表']")).not.toBeNull();
    expect(element.querySelector("nav[aria-label='管理页面']")).toBeNull();
    expect(
      h.calls.some((call) => call.url.startsWith("/v1/environments")),
    ).toBe(false);

    await click(element, "申请环境");
    expect(location.pathname + location.search).toBe("/tickets?view=acquire");
    const form = element.querySelector(".acquire-form")!;
    expect(form.closest("[hidden]")).toBeNull();
    await click(element, "查看当前可用性");
    await click(nav, "我的 Ticket");
    expect(form.closest("[hidden]")).not.toBeNull();
    await click(element, "申请环境");
    expect(
      (form.querySelector(".primary-button") as HTMLButtonElement).disabled,
    ).toBe(false);
    await submit(element, ".acquire-form");
    expect(active()).toBe("我的 Ticket");
    expect(location.pathname).toBe(`/tickets/${ids.ticket}`);
    expect(element.textContent).toContain("等待可用容量");
    expect(
      h.calls.filter((c) => c.url === "/v1/tickets" && c.method === "POST"),
    ).toHaveLength(1);
  });

  it("shows inline storage on a renter's Ticket and redirects unauthorized topology links", async () => {
    const h = harness({ initialTicket: true });
    const ticketHref = `/tickets/${ids.ticket}`;
    const element = await mount(h.client, ticketHref);
    await h.completeLogin();
    expect(location.pathname).toBe(ticketHref);
    const ticket = element.querySelector(`[data-ticket-id='${ids.ticket}']`)!;
    const equipment = ticket.querySelector("[aria-label='环境与存储']")!;
    expect(equipment.getAttribute("data-environment-id")).toBe(ids.environment);
    expect(equipment.textContent).toContain("/workspace");
    expect(ticket.querySelector("a[href^='/environments']")).toBeNull();
    expect(element.querySelector("[aria-label='环境视图']")).toBeNull();
    expect(element.textContent).not.toContain("资源拓扑");

    await act(async () => {
      history.replaceState(null, "", "/environments?view=topology");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(location.pathname + location.search).toBe("/tickets");
    expect(h.calls.some((call) => call.url.startsWith("/v1/machines"))).toBe(
      false,
    );
    expect(h.calls.some((call) => call.url === "/v1/environments")).toBe(false);
    expect(
      h.calls.filter(
        ({ method, url }) => method !== "GET" && url.startsWith("/v1/tickets"),
      ),
    ).toHaveLength(0);
  });

  it("checks the active Windows lease before offering its workspace credential", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      initialTicket: true,
      windowsConsole: true,
    });
    const base = { ticketId: ids.ticket, generation: 1, expiresAt: at };
    const get = vi
      .spyOn(h.client.ticketCapabilities, "getConsoleCredentials")
      .mockResolvedValueOnce({ ...base, status: "not_prepared" })
      .mockResolvedValueOnce({
        ...base,
        status: "not_prepared",
        canPrepare: true,
      });
    const prepare = vi
      .spyOn(h.client.ticketCapabilities, "prepareConsoleCredentials")
      .mockResolvedValue({
        ...base,
        status: "ready",
        authentication: {
          kind: "ephemeral_password",
          username: "workspace",
          password: "a".repeat(48),
        },
      });
    const element = await mount(h.client, "/tickets/" + ids.ticket);
    expect(get).not.toHaveBeenCalled();
    await click(element, "查看桌面凭据");
    expect(element.textContent).toContain("当前租约未提供桌面凭据");
    expect(prepare).not.toHaveBeenCalled();
    await act(async () => {
      history.pushState(null, "", "/tickets");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await act(async () => {
      history.pushState(null, "", "/tickets/" + ids.ticket);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await click(element, "查看桌面凭据");
    await click(element, "签发本租约的桌面凭据");
    expect(prepare).toHaveBeenCalledOnce();
    expect(
      element.querySelector("input[aria-label='临时密码']"),
    ).not.toBeNull();
    await click(element, "隐藏凭据");
    expect(element.querySelector("input[aria-label='临时密码']")).toBeNull();
  });
  it("opens the resource canvas for a restored administrator and retains environment and Ticket links", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      initialTicket: true,
      authPrincipal: {
        ...principal,
        role: "admin",
        scopes: [
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ],
      },
    });
    const element = await mount(h.client, "/");
    expect(location.pathname + location.search).toBe(
      "/environments?scope=managed",
    );
    const nav = element.querySelector("nav[aria-label='主导航']")!;
    expect(
      [...nav.querySelectorAll("a")].map((link) => link.textContent),
    ).toEqual(["环境", "Ticket", "我的存储", "远程", "源管理"]);
    expect(element.querySelector('[aria-label="资源拓扑画布"]')).not.toBeNull();
    await click(element, "环境列表");
    expect(
      h.calls.some((call) => {
        const url = new URL(call.url, "http://localhost");
        return (
          url.pathname === "/v1/environments" &&
          url.searchParams.get("scope") === "managed"
        );
      }),
    ).toBe(true);

    await act(async () => {
      history.pushState(
        null,
        "",
        `/environments/${ids.environment}?scope=managed`,
      );
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    const environment = element.querySelector(
      `article[data-environment-id='${ids.environment}']`,
    )!;
    expect(
      environment.querySelector("a[href*='view=topology']"),
    ).not.toBeNull();
    await click(environment, "查看 Ticket");
    expect(location.pathname).toBe(`/tickets/${ids.ticket}`);
    const detail = element.querySelector(`[data-ticket-id='${ids.ticket}']`)!;
    await click(detail, "查看环境");
    expect(location.pathname).toBe(`/environments/${ids.environment}`);
    expect(
      element.querySelector(
        `article[data-environment-id='${ids.environment}']`,
      ),
    ).not.toBeNull();
    await click(nav, "环境");
    expect(location.pathname + location.search).toBe(
      "/environments?scope=managed",
    );
  });

  it("keeps a late access reply with its original Ticket after navigation", async () => {
    const otherTicketId = "00000000-0000-4000-8000-000000000015";
    let finishAccess!: () => void;
    const beforeAccess = () =>
      new Promise<void>((resolve) => {
        finishAccess = resolve;
      });
    const h = harness({
      initialTicket: true,
      claimedAt: at,
      otherTicketId,
      beforeAccess,
    });
    const element = await mount(h.client, `/tickets/${ids.ticket}`);
    await h.completeLogin();
    await click(element, "获取访问材料");
    expect(finishAccess).toBeTypeOf("function");
    await act(async () => {
      history.pushState(null, "", `/tickets/${otherTicketId}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(
      element.querySelector("[data-ticket-id]")?.getAttribute("data-ticket-id"),
    ).toBe(otherTicketId);
    await act(async () => finishAccess());
    expect(
      element.querySelector("[data-ticket-id]")?.getAttribute("data-ticket-id"),
    ).toBe(otherTicketId);
    expect(element.textContent).not.toContain("短期访问材料");
  });

  it("preserves the new session's pending command when an old reply confirms", async () => {
    const otherTicketId = "00000000-0000-4000-8000-000000000015";
    const finishAccess: (() => void)[] = [];
    const h = harness({
      initiallyAuthenticated: true,
      initialTicket: true,
      claimedAt: at,
      otherTicketId,
      beforeAccess: () =>
        new Promise<void>((resolve) => {
          finishAccess.push(resolve);
        }),
    });
    const element = await mount(h.client, `/tickets/${ids.ticket}`);
    await click(element, "获取访问材料");
    expect(finishAccess).toHaveLength(1);
    await click(element, "退出");
    await h.completeLogin();
    await act(async () => {
      history.pushState(null, "", `/tickets/${otherTicketId}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await click(element, "获取访问材料");
    expect(finishAccess).toHaveLength(2);
    const pending = () =>
      JSON.parse(
        sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "[]",
      ).map((item: { command: { ticketId: string } }) => item.command.ticketId);
    expect(pending().sort()).toEqual([ids.ticket, otherTicketId]);

    await act(async () => finishAccess[0]!());
    expect(pending()).toEqual([otherTicketId]);
    expect(element.textContent).not.toContain("短期访问材料");
    await act(async () => finishAccess[1]!());
    expect(pending()).toEqual([]);
    expect(element.textContent).toContain("短期访问材料");
  });

  it("revalidates a changed browser session before showing the replacement role", async () => {
    let blockMe = false;
    let finishMe: (() => void) | undefined;
    const h = harness({
      initiallyAuthenticated: true,
      authPrincipal: {
        ...principal,
        consumerId: ids.machine,
        role: "admin",
        scopes: [
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ],
      },
      beforeMe: async () => {
        if (blockMe)
          await new Promise<void>((resolve) => {
            finishMe = resolve;
          });
      },
    });
    document.cookie = "hitchlet_csrf=original-fixture; path=/";
    const element = await mount(h.client, "/");
    expect(location.pathname + location.search).toBe(
      "/environments?scope=managed",
    );
    expect(element.querySelector('[aria-label="资源拓扑画布"]')).not.toBeNull();
    const switchStart = h.calls.length;
    blockMe = true;
    h.nextPrincipal(principal);
    await act(async () => {
      document.cookie = "hitchlet_csrf=replacement-fixture; path=/";
      window.dispatchEvent(new Event("focus"));
    });

    expect(finishMe).toBeTypeOf("function");
    expect(element.querySelector('[aria-label="资源拓扑画布"]')).toBeNull();
    expect(element.querySelector(".login-card input")).toBeNull();
    await act(async () => finishMe?.());

    expect(location.pathname + location.search).toBe("/tickets");
    const nav = element.querySelector('nav[aria-label="主导航"]')!;
    expect(
      [...nav.querySelectorAll("a")].map((link) => link.textContent),
    ).toEqual(["我的 Ticket", "我的存储", "远程"]);
    expect(
      h.calls.slice(switchStart).some(({ method }) => method === "DELETE"),
    ).toBe(false);
  });

  it("keeps registry settings at the installation root and opens the catalogue from the sidebar", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      authPrincipal: {
        ...principal,
        role: "admin",
        scopes: [
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ],
      },
    });
    const source = {
      id: "registry",
      name: "Registry",
      origin: "https://registry.example",
      cacheOrigin: null,
      version: 1,
      hasCredential: false,
    };
    const catalogue = vi
      .spyOn(h.client.artifactSources, "listForDisplay")
      .mockResolvedValue({
        sources: [source],
        artifacts: [],
      });
    const settings = vi
      .spyOn(h.client.artifactSources, "settings")
      .mockResolvedValue(source);
    const element = await mount(
      h.client,
      "/environments?view=artifact-sources",
    );
    const inspector = element.querySelector(".resource-inspector")!;
    expect(inspector.querySelector("h2")?.textContent).toBe("Hitchlet");
    expect(
      inspector.querySelector('[role="tab"][aria-selected="true"]')
        ?.textContent,
    ).toBe("配置");
    expect(
      inspector.querySelector(
        'nav[aria-label="管理页面"] [aria-pressed="true"]',
      )?.textContent,
    ).toBe("制品源");
    expect(inspector.querySelector('[aria-label="制品源设置"]')).not.toBeNull();
    expect(inspector.querySelector('[aria-label="制品目录"]')).toBeNull();
    expect(catalogue).not.toHaveBeenCalled();
    const link = element.querySelector<HTMLAnchorElement>(
      'nav[aria-label="主导航"] a[href="/sources"]',
    )!;
    expect(link.textContent).toBe("源管理");

    await act(async () => link.click());

    expect(location.pathname).toBe("/sources");
    expect(link.getAttribute("aria-current")).toBe("page");
    expect(element.querySelector('[aria-label="已发布制品"]')).not.toBeNull();
    expect(element.querySelector('[aria-label="制品源设置"]')).toBeNull();
    expect(catalogue).toHaveBeenCalledOnce();
    expect(settings).toHaveBeenCalledOnce();
    expect(h.streams.filter((stream) => !stream.closed)).toHaveLength(1);
  });

  it("preserves the selected device and manually expanded branches when leaving Remote", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      authPrincipal: {
        ...principal,
        role: "admin",
        scopes: [
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ],
      },
    });
    const machineKey = "machine:" + ids.machine;
    const deviceName = "Ubuntu 测试机";
    vi.spyOn(h.client.admin, "machines").mockResolvedValue([
      {
        machineId: ids.machine,
        name: deviceName,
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
        capacity: amounts,
        systemReserve: amounts,
        physicalUsage: amounts,
        workloadUsage: amounts,
        holds: [],
        dependencyTree: [
          {
            key: machineKey,
            parentKey: null,
            kind: "machine",
            id: ids.machine,
            name: deviceName,
            purpose: null,
            claimed: amounts,
          },
        ],
        canAdmitTenants: true,
        disabledReasons: [],
        nodes: [],
      },
    ]);
    vi.spyOn(h.client.admin.inventory, "cloudAccounts").mockResolvedValue({
      credentialsAvailable: true,
      accounts: [],
      providers: [],
    });
    vi.spyOn(h.client.admin.inventory, "hostRetirements").mockResolvedValue([
      {
        machineId: ids.machine,
        name: deviceName,
        mode: null,
        state: "registered",
        deviceService: true,
        remoteSsh: true,
        affectedTickets: [],
        pendingAllocations: 0,
      },
      {
        machineId: ids.node,
        name: "已归档测试机",
        mode: "normal",
        state: "retired",
        affectedTickets: [],
        pendingAllocations: 0,
      },
    ]);
    vi.spyOn(h.client.remote, "desktopProtocol").mockResolvedValue(null);
    vi.spyOn(h.client.remote, "targets").mockResolvedValue([
      { id: ids.machine, kind: "device", name: deviceName, protocols: ["ssh"] },
    ]);
    const openSession = vi
      .spyOn(h.client.remote, "open")
      .mockRejectedValue(new Error("terminal transport is tested separately"));
    const href =
      "/environments?view=topology&resource=" + encodeURIComponent(machineKey);
    const element = await mount(h.client, href);
    const topology = element.querySelector<HTMLElement>(".resource-workspace")!;
    const inspector = topology.querySelector(".resource-inspector")!;
    expect(inspector.querySelector("h2")?.textContent).toBe(deviceName);
    const retiredBranch = topology.querySelector<HTMLButtonElement>(
      '[aria-label="展开 已反注册设备 的下一级"]',
    )!;
    await act(async () => retiredBranch.click());
    expect(retiredBranch.getAttribute("aria-expanded")).toBe("true");
    expect(topology.textContent).toContain("已归档测试机");

    const nav = element.querySelector('nav[aria-label="主导航"]')!;
    const protocols = inspector.querySelector('[aria-label="远程入口"]')!;
    await click(protocols, "SSH");
    expect(openSession).toHaveBeenCalledOnce();
    expect(location.pathname + location.search).toBe("/remote");
    expect(topology.hidden).toBe(true);
    expect(nav.querySelector('a[title="环境"]')?.getAttribute("href")).toBe(
      href,
    );
    await click(nav, "环境");
    expect(location.pathname + location.search).toBe(href);
    expect(element.querySelector(".resource-workspace")).toBe(topology);
    expect(topology.hidden).toBe(false);
    expect(topology.querySelector(".resource-inspector")).toBe(inspector);
    expect(retiredBranch.getAttribute("aria-expanded")).toBe("true");

    await click(protocols, "SSH");
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(topology.hidden).toBe(true);
    await act(async () => {
      const returned = new Promise<void>((resolve) =>
        window.addEventListener("popstate", () => resolve(), { once: true }),
      );
      window.history.back();
      await returned;
    });
    expect(location.pathname + location.search).toBe(href);
    expect(topology.hidden).toBe(false);
    expect(topology.querySelector(".resource-inspector")).toBe(inspector);
    expect(retiredBranch.getAttribute("aria-expanded")).toBe("true");
    expect(topology.textContent).toContain("已归档测试机");
  });

  it("opens host enrollment only from private cloud and ignores the retired add-device action", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      authPrincipal: {
        ...principal,
        role: "admin",
        scopes: [
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ],
      },
    });
    const readSetup = vi
      .spyOn(h.client.admin.inventory, "hostEnrollmentSetup")
      .mockRejectedValueOnce(
        new ComputeClientError({
          code: "host_enrollment_not_configured",
          message: "host_enrollment_not_configured",
          statusCode: 503,
        }),
      )
      .mockResolvedValue({
        deviceOrigin: "https://hitchlet.example",
        cleanup: {
          sh: "https://hitchlet.example/join/CleanMachine.sh",
          cmd: "https://hitchlet.example/join/CleanMachine.cmd",
        },
      });
    vi.spyOn(h.client.admin.inventory, "hostRetirements").mockResolvedValue([]);
    const element = await mount(h.client, "/");
    expect(
      element.querySelector('[aria-label="资源拓扑画布"]')!.textContent,
    ).not.toContain("添加设备");

    await click(element, "私有云");

    const inspector = element.querySelector(".resource-inspector")!;
    expect(inspector.querySelector("h2")?.textContent).toBe("私有云");
    expect(
      inspector.querySelector('[role="tab"][aria-selected="true"]')
        ?.textContent,
    ).toBe("信息");
    await click(inspector, "登记");
    expect(
      inspector.querySelector('[role="tab"][aria-selected="true"]')
        ?.textContent,
    ).toBe("登记");
    expect(inspector.querySelector('[aria-label="主机接入方式"]')).toBeNull();
    expect(inspector.querySelector(".host-enrollment-name")?.textContent).toBe(
      "机器名",
    );
    expect(inspector.textContent).not.toContain("生成加入命令");
    expect(readSetup).toHaveBeenCalledOnce();
    expect(inspector.textContent).toContain("设备安装包");
    expect(inspector.textContent).toContain("「Hitchlet → 配置」");
    expect(inspector.querySelector(".host-enrollment-commands")).toBeNull();

    await click(inspector, "重试");
    expect(readSetup).toHaveBeenCalledTimes(2);
    const commands = Array.from(
      inspector.querySelectorAll<HTMLTextAreaElement>(
        ".host-enrollment textarea",
      ),
    );
    expect(
      Array.from(
        inspector.querySelectorAll(".host-enrollment [data-platform-icon]"),
        (icon) => icon.getAttribute("data-platform-icon"),
      ),
    ).toEqual(["linux", "macos", "windows"]);
    expect(commands.map((command) => command.readOnly)).toEqual([
      true,
      true,
      true,
    ]);
    expect(commands[0]?.value).toMatch(/wget .*\/join\/device\/linux\//);
    expect(commands[1]?.value).toMatch(
      /\/usr\/bin\/curl .*\/join\/device\/macos\//,
    );
    expect(commands[2]?.value).toMatch(/irm .*\/join\/device\/windows\//);
    expect(inspector.textContent).not.toContain("等待首次连接");
    expect(
      Array.from(
        inspector.querySelectorAll(
          ".host-enrollment .host-enrollment-command > label",
        ),
        (label) => label.textContent,
      ),
    ).toEqual(["", "", "PowerShell"]);
    const original = commands.map((command) => command.value);
    for (const command of original) {
      expect(command).toContain("u='https://hitchlet.example'");
      expect(command).toContain("install --controller ");
    }

    await enter(inspector, "默认使用目标机主机名", "Studio's Mac");
    expect(commands[0]?.value).toContain("--name 'Studio'\\''s Mac'");
    expect(commands[1]?.value).toContain("--name 'Studio'\\''s Mac'");
    expect(commands[2]?.value).toContain("'Studio''s Mac'");
    expect(readSetup).toHaveBeenCalledTimes(2);
    expect(inspector.textContent).not.toContain("清理");

    let addresses: DeviceDialAddress[] = [
      {
        direction: "controller",
        identity: ids.machine,
        origin: "https://listener.test",
      },
    ];
    vi.spyOn(h.client.admin.inventory, "deviceConnections").mockImplementation(
      async () => addresses,
    );
    const saveConnection = vi
      .spyOn(h.client.admin.inventory, "saveDeviceConnection")
      .mockImplementation(async (value) => {
        addresses = addresses.filter(
          (item) => item.identity !== value.identity,
        );
        if (value.direction === "device") return value;
        const address = {
          direction: "controller" as const,
          identity: value.identity,
          origin: value.origin,
        };
        addresses.push(address);
        return address;
      });
    await click(inspector, "主动登记");
    const details = inspector.querySelector<HTMLDetailsElement>(
      ".host-enrollment details",
    )!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    expect(details.querySelector('input[type="file"]')).toBeNull();
    const endpoint =
      details.querySelector<HTMLInputElement>('input[type="url"]')!;
    expect(endpoint.value).toBe("https://listener.test");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(endpoint, "https://moved.test");
      endpoint.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(details, "保存地址");
    expect(saveConnection).toHaveBeenLastCalledWith({
      identity: ids.machine,
      direction: "controller",
      origin: "https://moved.test",
    });
    await click(details, "停止拨号");
    expect(saveConnection).toHaveBeenLastCalledWith({
      identity: ids.machine,
      direction: "device",
    });
    expect(details.querySelector("fieldset")).toBeNull();

    await click(inspector, "被动登记");
    const restoredCommands = Array.from(
      inspector.querySelectorAll<HTMLTextAreaElement>(
        ".host-enrollment textarea",
      ),
    );
    const copyButton = inspector.querySelector<HTMLButtonElement>(
      '[aria-label="复制 Windows 加入命令"]',
    )!;
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      await act(async () => copyButton.click());
      expect(writeText).toHaveBeenCalledWith(restoredCommands[2]?.value);
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
    await enter(inspector, "默认使用目标机主机名", "");
    expect(restoredCommands.map((command) => command.value)).toEqual(original);

    await act(async () => {
      history.pushState(
        null,
        "",
        "/environments?view=topology&resource=hitchlet&action=add-machine",
      );
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    const restored = element.querySelector(".resource-inspector")!;
    expect(restored.querySelector("h2")?.textContent).toBe("Hitchlet");
    expect(restored.querySelector(".host-enrollment")).toBeNull();
    expect(readSetup).toHaveBeenCalledTimes(3);
  });

  it("keeps one App event subscription through admin polling, events and tab changes, then aborts it before a consumer session", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = harness({
        authPrincipal: {
          ...principal,
          role: "admin",
          scopes: [
            "tickets:read",
            "tickets:write",
            "tickets:revoke",
            "images:read",
            "events:read",
          ],
        },
      }),
      element = await mount(h.client, "/environments");
    await h.completeLogin();
    const singleSubscription = () => {
      const hints = [...element.querySelectorAll("p[role=status]")].filter(
        (p) => p.textContent?.includes("最后事件/连接"),
      );
      expect(hints).toHaveLength(1);
      expect(h.streams.filter((s) => !s.closed)).toHaveLength(1);
      expect(h.streams).toHaveLength(1);
    };
    singleSubscription();
    await click(element, "管理工作台");
    const configInspector = element.querySelector(".resource-inspector")!;
    expect(
      configInspector.querySelector('[aria-label="制品源设置"]'),
    ).toBeNull();
    expect(configInspector.textContent).not.toContain("总览");
    expect(configInspector.querySelector('[aria-label="资源概况"]')).toBeNull();
    const original = h.streams[0]!;
    for (let i = 1; i <= 4; i++) {
      await act(async () => {
        original.controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ id: String(i), aggregateType: "ticket", aggregateId: ids.ticket, aggregateVersion: i, eventType: "ticket.queued", occurredAt: at, payload: { phase: "queued" } })}\n\n`,
          ),
        );
        await vi.advanceTimersByTimeAsync(15000);
      });
      const inspector = element.querySelector(".resource-inspector")!;
      await click(inspector, "信息");
      const overview = inspector.querySelector('[aria-label="资源概况"]')!;
      expect(overview.textContent).not.toContain("最近服务端快照");
      expect(
        [...overview.querySelectorAll("dt")].map((field) => field.textContent),
      ).toEqual([
        "连接",
        "已登记设备",
        "运行节点",
        "后端连接",
        "已发布镜像版本",
      ]);
      await click(overview, "刷新状态");
      if (i % 2) {
        await click(inspector, "配置");
        await click(inspector, "Ticket 与操作");
      }
      await click(element, "我的环境");
      await click(element, "刷新列表");
      await click(element, "管理工作台");
      singleSubscription();
    }
    expect(
      h.calls.filter((c) => c.url === "/healthz").length,
    ).toBeGreaterThanOrEqual(5);
    expect(
      h.calls.filter((c) => c.url === "/v1/admin/overview").length,
    ).toBeGreaterThanOrEqual(5);
    await click(element, "退出");
    expect(original.signal.aborted).toBe(true);
    expect(original.closed).toBe(true);
    expect(h.streams.filter((s) => !s.closed)).toHaveLength(0);
    h.nextPrincipal({
      ...principal,
      consumerId: ids.node,
      scopes: ["tickets:read", "tickets:write", "images:read", "events:read"],
    });
    const callStartAsTenant = h.calls.length;
    await h.completeLogin();
    expect(location.pathname + location.search).toBe("/tickets");
    expect(
      h.calls
        .slice(callStartAsTenant)
        .some(({ url }) =>
          ["/v1/machines", "/v1/admin", "/v1/environments"].some((prefix) =>
            url.startsWith(prefix),
          ),
        ),
    ).toBe(false);
    expect(element.textContent).toContain("consumer ·");
    expect(element.querySelector("nav[aria-label='管理页面']")).toBeNull();
    expect(h.streams).toHaveLength(2);
    expect(h.streams.filter((s) => !s.closed).map((s) => s.consumerId)).toEqual(
      [ids.node],
    );
    expect(
      [...element.querySelectorAll("p[role=status]")].filter((p) =>
        p.textContent?.includes("最后事件/连接"),
      ),
    ).toHaveLength(1);
  });
  it("keeps a topology-targeted environment request on its chosen Engine", async () => {
    const h = harness({ initiallyAuthenticated: true, catalogTarget: true });
    const element = await mount(
      h.client,
      `/tickets?view=acquire&nodeId=${ids.node}&kind=container`,
    );
    const node = Array.from(element.querySelectorAll("label"))
      .find((label) => label.textContent?.startsWith("Node / Machine"))
      ?.querySelector("select");
    expect(node?.disabled).toBe(true);
    expect(node?.value).toBe(ids.node);
    await click(element, "可行性预检");
    const request = h.calls.find(
      (call) => call.url === "/v1/catalog/preview",
    )?.body;
    expect(JSON.parse(request ?? "null")).toMatchObject({
      kind: "container",
      allowedNodeIds: [ids.node],
    });
  });
  it("allows editing and preview after a failed health refresh while blocking submission", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = harness({ initiallyAuthenticated: true });
    const readHealth = vi.spyOn(h.client, "health");
    const element = await mount(h.client);
    await click(element, "申请环境");
    const acquire = element.querySelector<HTMLButtonElement>(
      ".acquire-form .primary-button",
    )!;
    expect(acquire.matches(":disabled")).toBe(false);
    expect(element.querySelector('[aria-label="控制面状态"]')).toBeNull();

    readHealth.mockRejectedValueOnce(new Error("请求超时"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(acquire.matches(":disabled")).toBe(true);
    expect(
      element.querySelector(".acquire-form select")?.matches(":disabled"),
    ).toBe(false);
    await click(element, "查看当前可用性");
    expect(
      h.calls.filter(({ url }) => url === "/v1/catalog/preview"),
    ).toHaveLength(1);
    await submit(element, ".acquire-form");
    expect(
      h.calls.some(
        ({ url, method }) => url === "/v1/tickets" && method === "POST",
      ),
    ).toBe(false);
    expect(element.querySelector('[aria-label="控制面状态"]')).toBeNull();
    expect(element.textContent).not.toContain("观测未知");
    expect(element.textContent).not.toContain("当前身份没有 Ticket 写权限");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(acquire.matches(":disabled")).toBe(false);
  });

  it.each(["recovery", "pending acquisition"] as const)(
    "keeps preview available during %s without sending an additional acquisition",
    async (reason) => {
      const h = harness({
        initiallyAuthenticated: true,
        ...(reason === "recovery"
          ? { recoveryState: "recovering" }
          : {
              prepared: {
                command: {
                  schemaVersion: 1,
                  contract: "consumer",
                  kind: "acquire",
                  idempotencyKey: "pending-application",
                  request: {
                    environment: { mode: "requirements", os: "linux" },
                  },
                },
                savedAt: at,
              },
            }),
      });
      const element = await mount(h.client, "/tickets?view=acquire");
      expect(
        element
          .querySelector(".acquire-form .primary-button")
          ?.matches(":disabled"),
      ).toBe(true);
      await click(element, "查看当前可用性");
      expect(
        h.calls.filter(({ url }) => url === "/v1/catalog/preview"),
      ).toHaveLength(1);
      await submit(element, ".acquire-form");
      expect(
        h.calls.some(
          ({ url, method }) => url === "/v1/tickets" && method === "POST",
        ),
      ).toBe(false);
    },
  );

  it("allows ticket writers across admin/consumer roles and blocks viewers", async () => {
    const admin = harness({
      authPrincipal: { ...principal, role: "admin", scopes: ["tickets:write"] },
    });
    const adminElement = await mount(admin.client);
    await admin.completeLogin();
    await click(adminElement, "申请环境");
    await click(adminElement, "查看当前可用性");
    const adminAcquire = adminElement.querySelector(
      ".acquire-form .primary-button",
    ) as HTMLButtonElement;
    expect(adminAcquire.matches(":disabled")).toBe(false);
    expect(adminElement.textContent).toContain("admin · 00000000");

    const viewer = harness({
      authPrincipal: { ...principal, role: "viewer", scopes: ["tickets:read"] },
    });
    const viewerElement = await mount(viewer.client);
    await viewer.completeLogin();
    await click(viewerElement, "申请环境");
    const viewerAcquire = viewerElement.querySelector(
      ".acquire-form .primary-button",
    ) as HTMLButtonElement;
    expect(viewerAcquire.matches(":disabled")).toBe(true);
    expect(viewerElement.textContent).toContain("没有 Ticket 写权限");
    await click(viewerElement, "查看当前可用性");
    expect(viewer.calls.some(({ url }) => url === "/v1/catalog/preview")).toBe(
      false,
    );
  });

  it("opens Logto once, restores the app session and offers a retry after a later 401", async () => {
    const h = harness();
    const replaceSignIn = vi.fn();
    const element = await mount(h.client, "/tickets", replaceSignIn);
    expect(replaceSignIn).toHaveBeenCalledExactlyOnceWith(
      "/v1/auth/login?returnTo=%2Ftickets",
    );
    expect(element.querySelector(".login-card a")).toBeNull();
    expect(element.querySelector("input[type=password]")).toBeNull();
    await h.completeLogin();
    expect(element.textContent).toContain("consumer · 00000000");
    const me = h.calls.find((item) => item.url === "/v1/auth/me");
    expect(me).toBeDefined();
    // An authenticated GET that later returns 401 expires the UI session without releasing tickets.
    const oldRoot = roots.pop()!;
    await act(async () => {
      oldRoot.unmount();
    });
    const refreshed = await mount(h.client, "/tickets", replaceSignIn);
    expect(refreshed.textContent).toContain("consumer · 00000000");
    h.expire();
    await click(refreshed, "刷新列表");
    expect(refreshed.textContent).toContain("登录 Hitchlet");
    expect(replaceSignIn).toHaveBeenCalledTimes(1);
    expect(
      h.calls.filter(
        (item) => item.url === "/v1/tickets" && item.method === "POST",
      ),
    ).toHaveLength(0);
  });

  it("preserves the original destination after an unsuccessful sign-in without redirecting again", async () => {
    const h = harness();
    const replaceSignIn = vi.fn();
    const target = "/tickets?view=acquire#requirements";
    await mount(h.client, target, replaceSignIn);
    const failed = await mount(h.client, "/?signIn=forbidden", replaceSignIn);
    expect(failed.textContent).toContain("此账号未关联 Hitchlet 用户");
    const href = failed.querySelector(".login-action")?.getAttribute("href");
    expect(
      new URL(href!, window.location.origin).searchParams.get("returnTo"),
    ).toBe(target);
    expect(replaceSignIn).toHaveBeenCalledTimes(1);
  });

  it("saves a prepared acquire command before the first POST and submits once", async () => {
    const h = harness();
    const element = await mount(h.client);
    await h.completeLogin();
    await click(element, "申请环境");
    await click(element, "查看当前可用性");
    await submit(element, ".acquire-form");
    const call = h.calls.find(
      (item) => item.url === "/v1/tickets" && item.method === "POST",
    );
    expect(call?.preparedAtSend).toBeTruthy();
    expect(JSON.parse(call!.preparedAtSend!)[0].command.kind).toBe("acquire");
    expect(JSON.parse(call!.body!)).toEqual({
      environment: { mode: "requirements", os: "linux" },
    });
    expect(
      h.calls.filter(
        (item) => item.url === "/v1/tickets" && item.method === "POST",
      ),
    ).toHaveLength(1);
    expect(element.textContent).toContain("申请已受理");
  });

  it("does not evict unresolved commands or send a new request when recovery storage is full", async () => {
    const saved = Array.from({ length: 8 }, (_, index) => ({
      command: {
        schemaVersion: 1,
        contract: "consumer",
        kind: "end",
        idempotencyKey: `pending-${index}`,
        ticketId: ids.ticket,
        request: { desiredState: "closed" },
      },
      savedAt: at,
    }));
    const h = harness({ prepared: saved[0] });
    sessionStorage.setItem(
      `hitchlet.prepared.v1.${ids.consumer}`,
      JSON.stringify(saved),
    );
    const element = await mount(h.client);
    await h.completeLogin();
    await click(element, "申请环境");
    await click(element, "查看当前可用性");
    await submit(element, ".acquire-form");
    expect(
      h.calls.some(
        (item) => item.url === "/v1/tickets" && item.method === "POST",
      ),
    ).toBe(false);
    expect(
      JSON.parse(
        sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "[]",
      ),
    ).toEqual(saved);
    expect(element.textContent).toContain("待恢复操作已达 8 条上限");
  });

  it("preserves saved recovery commands beyond the current UI cap when one is resolved", async () => {
    const commands = Array.from({ length: 9 }, (_, index) => ({
      command: {
        schemaVersion: 1,
        contract: "consumer",
        kind: "acquire",
        idempotencyKey: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        request: {
          image: { versionId: ids.image },
          resources: amounts,
          networkProfileId: ids.network,
        },
      },
      savedAt: at,
    }));
    const h = harness();
    sessionStorage.setItem(
      `hitchlet.prepared.v1.${ids.consumer}`,
      JSON.stringify(commands),
    );
    const element = await mount(h.client);
    await h.completeLogin();
    expect(element.textContent).toContain("待恢复操作");
    await click(element, "恢复原操作");

    const remaining = JSON.parse(
      sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "[]",
    );
    expect(remaining).toHaveLength(8);
    expect(
      remaining.map(
        (item: { command: { idempotencyKey: string } }) =>
          item.command.idempotencyKey,
      ),
    ).toContain(commands[8]!.command.idempotencyKey);
  });

  it("retains retired requests without blocking current acquisitions", async () => {
    const saved = Array.from({ length: 8 }, (_, index) => ({
      command: {
        schemaVersion: 1,
        kind: "acquire",
        idempotencyKey: `retired-${index}`,
        request: {
          image: { versionId: ids.image },
          resources: amounts,
          networkProfileId: ids.network,
        },
      },
      savedAt: at,
    }));
    const h = harness();
    const key = `hitchlet.prepared.v1.${ids.consumer}`;
    sessionStorage.setItem(key, JSON.stringify(saved));
    const element = await mount(h.client);
    await h.completeLogin();
    expect(element.textContent).toContain("原协议已退役");
    await click(element, "申请环境");
    await click(element, "查看当前可用性");
    await submit(element, ".acquire-form");
    expect(
      h.calls.filter(
        (item) => item.url === "/v1/tickets" && item.method === "POST",
      ),
    ).toHaveLength(1);
    expect(JSON.parse(sessionStorage.getItem(key) ?? "[]")).toEqual(saved);
  });

  it("keeps the original end command if the response cannot be read", async () => {
    const h = harness({ initialTicket: true, malformedEndResponse: true });
    const element = await mount(h.client, `/tickets/${ids.ticket}`);
    await h.completeLogin();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(element, "归还环境");
    const saved = JSON.parse(
      sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "[]",
    );
    expect(saved).toHaveLength(1);
    expect(saved[0].command).toMatchObject({
      kind: "end",
      contract: "consumer",
      ticketId: ids.ticket,
      request: { desiredState: "closed" },
    });
    expect(element.textContent).toContain("INVALID_RESPONSE");
    expect(h.calls.filter((item) => item.method === "PATCH")).toHaveLength(1);
  });

  it("shows ready access and returns the same Ticket with one confirmed end request", async () => {
    const h = harness({ initialTicket: true });
    const element = await mount(h.client, `/tickets/${ids.ticket}`);
    await h.completeLogin();
    expect(element.textContent).toContain("使用已授权");
    expect(element.textContent).not.toContain("手动续租");
    expect(element.textContent).not.toContain("首次接用 / Claim");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click(element, "归还环境");
    expect(h.calls.some((item) => item.method === "PATCH")).toBe(false);
    await click(element, "获取访问材料");
    expect(element.textContent).toContain("short-secret");
    expect(element.textContent).toContain(
      "SSH 主机指纹：SHA256:fixtureHostKeyFingerprint",
    );
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      await click(element, "复制访问材料");
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining(
          "Host key fingerprint: SHA256:fixtureHostKeyFingerprint",
        ),
      );
    } finally {
      if (originalClipboard)
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
    expect(
      sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`),
    ).not.toContain("short-secret");
    confirm.mockReturnValue(true);
    await click(element, "归还环境");
    const writes = h.calls.filter((item) => item.method === "PATCH");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.url).toBe(`/v1/tickets/${ids.ticket}`);
    expect(JSON.parse(writes[0]!.body!)).toEqual({ desiredState: "closed" });
    expect(h.calls.some((item) => item.url.endsWith("/renew"))).toBe(false);
    await click(element, "刷新详情");
    expect(element.textContent).toContain("已结束");
    expect(element.querySelector(".access-card")).toBeNull();
    expect(element.textContent).not.toContain("short-secret");
  });

  it.each(["queued", "ready"] as const)(
    "uses the same end request for a %s Ticket while recovery is unavailable",
    async (phase) => {
      const h = harness({
        initialTicket: true,
        initialPhase: phase,
        recoveryState: "unavailable",
      });
      const element = await mount(h.client, `/tickets/${ids.ticket}`);
      await h.completeLogin();
      vi.spyOn(window, "confirm").mockReturnValue(true);
      await click(element, phase === "queued" ? "撤回申请" : "归还环境");
      expect(h.calls.find((item) => item.method === "PATCH")?.url).toBe(
        `/v1/tickets/${ids.ticket}`,
      );
      expect(element.textContent).toContain(
        phase === "queued" ? "Ticket 已结束" : "已受理，环境正在回收",
      );
    },
  );

  it("shows the confirmed deadline and a missing SSH fingerprint", async () => {
    const h = harness({ initialTicket: true, accessFingerprint: null });
    const element = await mount(h.client, `/tickets/${ids.ticket}`);
    await h.completeLogin();
    expect(element.textContent).toContain(
      new Date("2026-10-19T01:00:00.000Z").toLocaleString("zh-CN"),
    );
    await click(element, "获取访问材料");
    expect(element.textContent).toContain(
      "SSH 主机指纹：服务未提供（不可据此验证主机身份）",
    );
  });

  it("waits for Hitchlet to confirm delivery without exposing claim or access", async () => {
    const h = harness({ initialTicket: true, claimedAt: null });
    const element = await mount(h.client, `/tickets/${ids.ticket}`);
    await h.completeLogin();
    expect(element.textContent).toContain("准备环境");
    expect(element.querySelector(".workbench-detail h2")?.textContent).toBe(
      "准备环境",
    );
    const access = [...element.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("获取访问材料"),
    );
    expect(access?.disabled).toBe(true);
    expect(h.calls.some((item) => item.url.endsWith("/renew"))).toBe(false);
  });

  it("resumes a saved command with its exact original key and body", async () => {
    const command = {
      schemaVersion: 1,
      contract: "consumer",
      kind: "acquire",
      idempotencyKey: "original-idempotency-key",
      request: {
        image: { imageId: ids.image, alias: "latest" },
        resources: amounts,
        networkProfileId: ids.network,
      },
    };
    const h = harness({ prepared: { command, savedAt: at } });
    const element = await mount(h.client);
    await h.completeLogin();
    await click(element, "恢复原操作");
    const post = h.calls.find(
      (item) => item.url === "/v1/tickets" && item.method === "POST",
    );
    expect(post?.headers.get("Idempotency-Key")).toBe(command.idempotencyKey);
    expect(JSON.parse(post!.body!)).toEqual(command.request);
    expect(sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`)).toBe(
      "[]",
    );
  });

  it("shows access recovered for the original Ticket without persisting the material", async () => {
    const command = {
      schemaVersion: 1,
      kind: "access",
      ticketId: ids.ticket,
      idempotencyKey: "saved-access",
      request: { generation: 1 },
    };
    const h = harness({
      initialTicket: true,
      prepared: { command, savedAt: at },
    });
    const element = await mount(h.client, `/tickets/${ids.ticket}`);
    await h.completeLogin();
    await click(element, "恢复原操作");
    const write = h.calls.find(
      (item) =>
        item.url === `/v1/tickets/${ids.ticket}/access` &&
        item.method === "POST",
    );
    expect(write?.headers.get("Idempotency-Key")).toBe(command.idempotencyKey);
    expect(element.textContent).toContain("short-secret");
    expect(sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`)).toBe(
      "[]",
    );
  });

  it("keeps refreshes read-only and clears polling timers on unmount", async () => {
    const h = harness({ initialTicket: true });
    const element = await mount(h.client);
    await h.completeLogin();
    await click(element, "刷新列表");
    expect(
      h.calls.filter(
        (item) => item.url === "/v1/tickets" && item.method === "POST",
      ),
    ).toHaveLength(0);
    const countBeforeUnmount = h.calls.length;
    vi.useFakeTimers();
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(h.calls).toHaveLength(countBeforeUnmount);
  });

  it("hides private data and offers retry when the controller has not confirmed logout", async () => {
    let rejectFirstLogout: (() => void) | undefined;
    let logoutAttempts = 0;
    const h = harness({
      initiallyAuthenticated: true,
      initialTicket: true,
      beforeLogout: async () => {
        if (++logoutAttempts !== 1) return;
        await new Promise<void>((_resolve, reject) => {
          rejectFirstLogout = () =>
            reject(new TypeError("connection interrupted"));
        });
      },
    });
    const element = await mount(h.client, `/tickets/${ids.ticket}`);
    expect(element.querySelector("[data-ticket-id]")).not.toBeNull();
    const logout = [...element.querySelectorAll("button")].find(
      (button) => button.textContent === "退出",
    )!;
    await act(async () => {
      logout.click();
      logout.click();
    });
    expect(logoutAttempts).toBe(1);
    await act(async () => rejectFirstLogout?.());

    expect(element.textContent).toContain("无法确认已退出");
    expect(element.textContent).not.toContain("已退出会话。");
    expect(element.querySelector("[data-ticket-id]")).toBeNull();
    expect(element.querySelector(".login-card input")).toBeNull();

    await click(element, "重试退出");
    expect(logoutAttempts).toBe(2);
    expect(element.querySelector(".login-card a")).not.toBeNull();
    expect(element.textContent).toContain("已退出会话。");
  });

  it("retains an unconfirmed logout across reload and leaves a replacement identity signed in", async () => {
    let logoutAttempts = 0;
    const h = harness({
      initiallyAuthenticated: true,
      authPrincipal: {
        ...principal,
        consumerId: ids.machine,
        role: "admin",
        scopes: [
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ],
      },
      beforeLogout: async () => {
        logoutAttempts += 1;
        throw new TypeError("connection interrupted");
      },
    });
    document.cookie = "hitchlet_csrf=original-fixture; path=/";
    const oldConsole = await mount(h.client, "/");
    await click(oldConsole, "退出");
    expect(logoutAttempts).toBe(1);
    expect(oldConsole.textContent).toContain("无法确认已退出");

    await act(async () => roots.pop()!.unmount());
    h.nextPrincipal(principal);
    document.cookie = "hitchlet_csrf=replacement-fixture; path=/";
    const replacementConsole = await mount(h.client, "/");
    expect(replacementConsole.textContent).toContain("无法确认已退出");
    expect(replacementConsole.querySelector(".login-card input")).toBeNull();
    await click(replacementConsole, "重试退出");

    expect(logoutAttempts).toBe(1);
    expect(location.pathname).toBe("/tickets");
    expect(
      replacementConsole.querySelector('nav[aria-label="主导航"]')?.textContent,
    ).toBe("我的 Ticket我的存储远程");
  });

  it("logs out the session without cancelling or releasing any Ticket", async () => {
    const h = harness({ initialTicket: true });
    const element = await mount(h.client);
    await h.completeLogin();
    await click(element, "退出");
    expect(element.textContent).toContain(
      "现有 Ticket 和租约不会因此自动取消或释放",
    );
    expect(
      h.calls.some(
        (item) => item.url === "/v1/auth/session" && item.method === "DELETE",
      ),
    ).toBe(true);
    expect(
      h.calls.some(
        (item) => item.url.endsWith("/cancel") || item.url.endsWith("/release"),
      ),
    ).toBe(false);
  });
});

it.each([false, true])(
  "passes actual App connection failure=%s into maintenance independently of overview",
  async (failed) => {
    const h = harness({
      authPrincipal: {
        ...principal,
        role: "admin",
        scopes: [
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ],
      },
    });
    if (failed)
      vi.spyOn(h.client, "health").mockRejectedValue(
        new Error("synthetic disconnected"),
      );
    const element = await mount(h.client, "/environments");
    await h.completeLogin();
    await click(element, "管理工作台");
    await click(element, "验证、机器与系统维护");
    const section = [...element.querySelectorAll(".admin-card")].find((n) =>
      n.textContent?.includes("验证用授权挂载（可选）"),
    )!;
    expect(section.querySelector("fieldset")!.disabled).toBe(failed);
    expect(element.querySelector('[aria-label="控制面状态"]')).toBeNull();
  },
);

it.each([
  ["device", false],
  ["device", true],
  ["lease", false],
  ["lease", true],
] as const)(
  "opens the selected VNC desktop from the App for %s (already open: %s)",
  async (kind, alreadyOpen) => {
    const h = harness({ initiallyAuthenticated: true });
    vi.spyOn(h.client.remote, "targets").mockResolvedValue([
      {
        id: ids.machine,
        kind,
        name: "Desktop fixture",
        protocols: alreadyOpen ? ["ssh", "vnc"] : ["ssh"],
      },
    ]);
    const open = vi
      .spyOn(h.client.remote, "open")
      .mockRejectedValue(new Error("socket outside this test"));
    await mount(
      h.client,
      `/remote?target=${kind}%3A${ids.machine}&protocol=vnc&desktop=xfce&connect=new`,
    );
    expect(open).toHaveBeenCalledExactlyOnceWith({
      kind,
      id: ids.machine,
      protocol: "vnc",
      desktop: "xfce",
    });
  },
);

describe("project network acquisition", () => {
  async function selectField(form: Element, label: string, value: string) {
    const field = form.querySelector<HTMLSelectElement>(
      `[aria-label="${label}"]`,
    )!;
    await act(async () => {
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  const macosCatalog = {
    initiallyAuthenticated: true,
    projects: "empty",
    catalogTarget: true,
    vmImage: true,
    guestNetworking: "arm64",
    macosNetworking: true,
    vmOs: "macos",
    profileProject: {
      services: false,
      linuxVm: false,
      designatedExit: false,
      macosVm: { services: true },
    },
  } as const;

  it.each(["exact", "requirements", "image"] as const)(
    "previews and requests macOS VM services from the matching profile (%s)",
    async (mode) => {
      const h = harness(macosCatalog);
      const exact = mode === "exact";
      const element = await mount(
        h.client,
        exact
          ? `/tickets?view=acquire&nodeId=${ids.node}&kind=vm&networkId=${ids.artifact}`
          : mode === "image"
            ? "/tickets?view=acquire"
            : `/?networkId=${ids.artifact}`,
      );
      const form = element.querySelector(".acquire-form")!;
      if (mode === "image") {
        await selectField(form, "环境需求", "image");
        await selectField(form, "系统镜像", ids.image);
      } else if (!exact) {
        await selectField(form, "操作系统", "macos");
      }
      expect(form.textContent).not.toContain("暂不支持虚拟机");
      expect(form.querySelector('[aria-label="项目网络"]')).not.toBeNull();
      await click(form, "添加项目服务");
      await enter(form, "服务别名 1", "api");
      await enter(form, "服务端口 1", "8080");
      if (mode === "image")
        expect(form.textContent).toContain("自动创建临时项目网络");
      await click(form, exact ? "可行性预检" : "查看当前可用性");
      await submit(element, ".acquire-form");
      const sent = h.calls.find(
        (c) => c.url === "/v1/tickets" && c.method === "POST",
      );
      const body = JSON.parse(sent?.body ?? "null");
      const preview = h.calls.find((c) => c.url === "/v1/catalog/preview");
      expect(JSON.parse(preview?.body ?? "null")).toEqual(body);
      expect(body).toMatchObject({
        projectServices: [{ protocol: "http", port: 8080, alias: "api" }],
        ...(exact
          ? {
              kind: "vm",
              networkProfileId: ids.network,
              allowedNodeIds: [ids.node],
            }
          : {
              environment:
                mode === "image"
                  ? { mode, versionId: ids.image }
                  : { mode, os: "macos" },
            }),
      });
      if (mode === "image") expect(body).not.toHaveProperty("network");
      else
        expect(body.network).toEqual({ mode: "join", networkId: ids.artifact });
      expect(body).not.toHaveProperty("access");
      if (exact) expect(body).not.toHaveProperty("guestOs");
      expect(sent?.body).not.toMatch(
        /macosVm|guestOrigins|setupKey|tart|netbird/i,
      );
    },
  );

  it("preserves explicit macOS service intent when switching to a Linux-only profile", async () => {
    const h = harness(macosCatalog);
    const element = await mount(
      h.client,
      `/tickets?view=acquire&nodeId=${ids.node}&kind=vm`,
    );
    const form = element.querySelector(".acquire-form")!;
    await selectField(form, "客体操作系统", "macos");
    await click(form, "添加项目服务");
    await selectField(form, "网络", ids.machine);
    expect(form.querySelector('[aria-label="项目网络"]')).toBeNull();
    expect(form.textContent).toContain("移除服务");
    await submit(element, ".acquire-form");
    expect(
      h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
    ).toBe(false);
    await selectField(form, "网络", ids.network);
    await submit(element, ".acquire-form");
    const sent = h.calls.find(
      (c) => c.url === "/v1/tickets" && c.method === "POST",
    );
    expect(JSON.parse(sent?.body ?? "null")).toMatchObject({
      guestOs: "macos",
      projectServices: [{ protocol: "http", port: 80 }],
    });
  });

  it.each([
    { macosNetworking: false },
    { imageArchitecture: "amd64" as const },
    { vmOs: "linux" as const },
  ])(
    "does not combine unrelated macOS and Linux VM grants or architectures (%j)",
    async (change) => {
      const h = harness({ ...macosCatalog, ...change });
      const element = await mount(
        h.client,
        `/tickets?view=acquire&nodeId=${ids.node}&kind=vm&networkId=${ids.artifact}`,
      );
      const form = element.querySelector(".acquire-form")!;
      expect(form.textContent).not.toContain("添加项目服务");
      expect(form.textContent).toContain("清除项目网络选择");
      expect(form.querySelector('[aria-label="项目网络"]')).toBeNull();
    },
  );

  it("allows joining without advertising macOS publishing via Docker grants", async () => {
    const h = harness({
      ...macosCatalog,
      directory: true,
      profileProject: {
        ...macosCatalog.profileProject,
        services: true,
        macosVm: { services: false },
      },
    });
    const element = await mount(h.client, "/?networkId=" + ids.artifact);
    const form = element.querySelector(".acquire-form")!;
    await selectField(form, "操作系统", "macos");
    expect(form.textContent).not.toContain("添加项目服务");
    expect(form.querySelector('[aria-label="项目网络"]')).not.toBeNull();
    await submit(element, ".acquire-form");
    const sent = h.calls.find(
      (c) => c.url === "/v1/tickets" && c.method === "POST",
    );
    expect(JSON.parse(sent?.body ?? "null")).toMatchObject({
      network: { mode: "join", networkId: ids.artifact },
      environment: { mode: "requirements", os: "macos" },
    });
  });

  it.each([false, true])(
    "honors profile-specific project capabilities without requiring a profile (vm=%s)",
    async (vm) => {
      const h = harness({
        initiallyAuthenticated: true,
        catalogTarget: true,
        projects: "empty",
        directory: true,
        ...(vm && { vmImage: true, guestNetworking: "amd64" as const }),
        profileProject: {
          services: false,
          linuxVm: false,
          designatedExit: true,
        },
      });
      const element = await mount(h.client, "/tickets?view=acquire");
      const form = element.querySelector(".acquire-form")!;
      const profile =
        form.querySelector<HTMLSelectElement>('[aria-label="网络"]')!;
      expect(profile.value).toBe("");
      expect(form.textContent).toContain("指定出口");
      expect(form.textContent).not.toContain("添加项目服务");
      if (vm) expect(form.querySelector('[aria-label="项目网络"]')).toBeNull();
      await act(async () => {
        profile.value = ids.machine;
        profile.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(form.textContent).not.toContain("指定出口");
      expect(form.querySelector('[aria-label="项目网络"]')).not.toBeNull();
      if (!vm) expect(form.textContent).toContain("添加项目服务");
      await act(async () => {
        profile.value = "";
        profile.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(form.textContent).toContain("指定出口");
    },
  );

  it("shows VM network scope without provider-specific instructions on a selected AMD64 node", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      catalogTarget: true,
      projects: "empty",
      vmImage: true,
      guestNetworking: "amd64",
      profileProject: { services: false, linuxVm: true, designatedExit: false },
    });
    const element = await mount(
      h.client,
      "/tickets?view=acquire&nodeId=" + ids.node + "&kind=vm",
    );
    const form = element.querySelector(".acquire-form")!;
    expect(
      form.querySelector<HTMLSelectElement>('[aria-label="网络"]')?.value,
    ).toBe(ids.network);
    expect(form.textContent).toContain("原有访问范围");
    expect(form.textContent).not.toMatch(/Tart|Softnet/);
    expect(form.querySelector('[aria-label="项目网络"]')).not.toBeNull();
  });

  it("refreshes the directory on delivery and backs off while a developer device stays offline", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      initialTicket: true,
      initialPhase: "queued",
      projects: "shared",
      directory: true,
    });
    const catalog = vi.spyOn(h.client, "catalog");
    vi.useFakeTimers();
    const loading = mount(h.client, "/tickets/" + ids.ticket);
    await vi.advanceTimersByTimeAsync(0);
    const element = await loading;
    expect(element.textContent).not.toContain("http://api.team.test:8080");
    const pending = catalog.mock.calls.length;
    h.deliverTicket();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(element.textContent).toContain("http://api.team.test:8080");
    expect(pending).toBe(1);
    expect(catalog).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(catalog).toHaveBeenCalledTimes(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(catalog).toHaveBeenCalledTimes(6);
  });

  it.each([false, true])(
    "previews and submits declared project services through both views (exact=%s)",
    async (exact) => {
      const h = harness({
        initiallyAuthenticated: true,
        catalogTarget: exact,
        projects: "empty",
        directory: true,
      });
      const element = await mount(
        h.client,
        exact
          ? `/tickets?view=acquire&nodeId=${ids.node}&kind=container&networkId=${ids.artifact}`
          : `/?networkId=${ids.artifact}`,
      );
      await click(element, "添加项目服务");
      await enter(element, "服务别名 1", "w-forbidden");
      await submit(element, ".acquire-form");
      expect(
        h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
      ).toBe(false);
      await enter(element, "服务别名 1", "api");
      await enter(element, "服务端口 1", "8080");
      await click(element, exact ? "可行性预检" : "查看当前可用性");
      await submit(element, ".acquire-form");
      for (const url of ["/v1/catalog/preview", "/v1/tickets"]) {
        const body = h.calls.find(
          (c) => c.url === url && c.method === "POST",
        )?.body;
        expect(JSON.parse(body ?? "null")).toMatchObject({
          projectServices: [{ protocol: "http", port: 8080, alias: "api" }],
          network: { mode: "join", networkId: ids.artifact },
        });
      }
    },
  );

  it.each([false, true])(
    "keeps a shared link absent from the catalog and an independent profile (exact=%s)",
    async (exact) => {
      const h = harness({
        initiallyAuthenticated: true,
        catalogTarget: exact,
        projects: "empty",
      });
      const href = exact
        ? `/tickets?view=acquire&nodeId=${ids.node}&kind=container&networkId=${ids.artifact}`
        : `/?networkId=${ids.artifact}`;
      const element = await mount(h.client, href);
      const form = element.querySelector(".acquire-form")!;
      expect(form.closest("[hidden]")).toBeNull();
      expect(
        form.querySelector<HTMLInputElement>('[aria-label="分享链接或网络 ID"]')
          ?.value,
      ).toBe(ids.artifact);
      expect(
        h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
      ).toBe(false);
      const profile =
        form.querySelector<HTMLSelectElement>('[aria-label="网络"]')!;
      await act(async () => {
        profile.value = ids.network;
        profile.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await click(element, exact ? "可行性预检" : "查看当前可用性");
      await submit(element, ".acquire-form");
      const preview = h.calls.find((c) => c.url === "/v1/catalog/preview");
      const sent = h.calls.find(
        (c) => c.url === "/v1/tickets" && c.method === "POST",
      );
      const body = JSON.parse(sent?.body ?? "null");
      expect(body).toMatchObject({
        networkProfileId: ids.network,
        network: { mode: "join", networkId: ids.artifact },
      });
      expect(JSON.parse(preview?.body ?? "null")).toEqual(body);
      expect(
        JSON.parse(sent?.preparedAtSend ?? "[]")[0].command.request,
      ).toEqual(body);
    },
  );
  it("does not turn a malformed network link into an independent application", async () => {
    const h = harness({ initiallyAuthenticated: true, projects: "empty" });
    const element = await mount(h.client, "/?networkId=bad");
    expect(element.textContent).toContain("完整网络 ID");
    await submit(element, ".acquire-form");
    expect(
      h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
    ).toBe(false);
    await enter(
      element,
      "分享链接或网络 ID",
      window.location.origin + "/?networkId=" + ids.artifact,
    );
    await submit(element, ".acquire-form");
    const sent = h.calls.find(
      (c) => c.url === "/v1/tickets" && c.method === "POST",
    );
    expect(JSON.parse(sent?.body ?? "null").network).toEqual({
      mode: "join",
      networkId: ids.artifact,
    });
  });
  it("requires an explicit choice before abandoning a shared link without a network grant", async () => {
    const h = harness({ initiallyAuthenticated: true });
    const element = await mount(h.client, "/?networkId=" + ids.artifact);
    await submit(element, ".acquire-form");
    expect(
      h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
    ).toBe(false);
    const choice = element.querySelector<HTMLSelectElement>(
      '[aria-label="项目网络"]',
    )!;
    await act(async () => {
      choice.value = "";
      choice.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(element.querySelector('[aria-label="项目网络"]')).toBeNull();
    await submit(element, ".acquire-form");
    expect(
      h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
    ).toBe(true);
  });
  it.each(["shared", "bridge"] as const)(
    "offers only guest-compatible projects to a Linux VM (%s)",
    async (projects) => {
      const h = harness({
        initiallyAuthenticated: true,
        projects,
        catalogTarget: true,
        vmImage: true,
        guestNetworking: "arm64",
      });
      const element = await mount(
        h.client,
        "/tickets?view=acquire&nodeId=" + ids.node + "&kind=vm",
      );
      const select = element.querySelector<HTMLSelectElement>(
        '.acquire-form [aria-label="项目网络"]',
      )!;
      expect(select).toBeTruthy();
      expect([...select.options].some((o) => o.value === ids.artifact)).toBe(
        projects === "shared",
      );
    },
  );
  it("retains but does not submit a known container-only link for a guest", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      projects: "bridge",
      catalogTarget: true,
      vmImage: true,
      guestNetworking: "arm64",
    });
    const element = await mount(
      h.client,
      "/tickets?view=acquire&nodeId=" +
        ids.node +
        "&kind=vm&networkId=" +
        ids.artifact,
    );
    const form = element.querySelector(".acquire-form")!;
    expect(form.textContent).toContain("这个项目网络仅支持容器");
    expect(
      form.querySelector<HTMLInputElement>('[aria-label="分享链接或网络 ID"]')
        ?.value,
    ).toBe(ids.artifact);
    expect(form.querySelector(".primary-button:disabled")).not.toBeNull();
    await submit(element, ".acquire-form");
    expect(
      h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
    ).toBe(false);
  });
  it.each([
    ["arm64", true],
    ["arm64", false],
    ["amd64", true],
    ["amd64", false],
  ] as const)(
    "retains a shared Linux VM project on an authorized %s target (exact=%s)",
    async (guestNetworking, exact) => {
      const h = harness({
        initiallyAuthenticated: true,
        projects: "empty",
        catalogTarget: true,
        vmImage: true,
        guestNetworking,
      });
      const element = await mount(
        h.client,
        exact
          ? "/tickets?view=acquire&nodeId=" +
              ids.node +
              "&kind=vm&networkId=" +
              ids.artifact
          : "/?networkId=" + ids.artifact,
      );
      const form = element.querySelector(".acquire-form")!;
      expect(
        form.querySelector<HTMLSelectElement>('[aria-label="项目网络"]')?.value,
      ).toBe("link");
      expect(form.textContent).not.toContain("自动（支持时新建容器项目网）");
      await click(element, exact ? "可行性预检" : "查看当前可用性");
      await submit(element, ".acquire-form");
      const sent = h.calls.find(
        (c) => c.url === "/v1/tickets" && c.method === "POST",
      );
      const body = JSON.parse(sent?.body ?? "null");
      const preview = h.calls.find((c) => c.url === "/v1/catalog/preview");
      expect(JSON.parse(preview?.body ?? "null")).toEqual(body);
      expect(body).toMatchObject({
        network: { mode: "join", networkId: ids.artifact },
      });
      if (exact)
        expect(body).toMatchObject({
          kind: "vm",
          networkProfileId: ids.network,
        });
      expect(JSON.stringify(sent?.body)).not.toMatch(
        /guestNetworking|managementOrigin|setupKey|guestNodeIds|hyperv|tart_nat/i,
      );
    },
  );

  it("keeps Docker project options out of a manually selected Linux VM in a mixed catalog", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      projects: "bridge",
      catalogTarget: true,
      vmImage: true,
      alsoContainer: true,
      guestNetworking: "amd64",
      directory: true,
    });
    const element = await mount(h.client, "/?networkId=" + ids.artifact);
    const form = element.querySelector(".acquire-form")!;
    expect(form.textContent).toContain("添加项目服务");
    for (const value of ["manual", ids.node]) {
      const option = form.querySelector<HTMLOptionElement>(
        'option[value="' + value + '"]',
      )!;
      const select = option.closest("select")!;
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    }
    expect(form.textContent).not.toContain("添加项目服务");
    expect(form.textContent).toContain("这个项目网络仅支持容器");
    await submit(element, ".acquire-form");
    expect(
      h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
    ).toBe(false);
  });

  it("creates a temporary Linux amd64 project without exposing VM routing choices", async () => {
    const h = harness({
      initiallyAuthenticated: true,
      projects: "empty",
      catalogTarget: true,
      vmImage: true,
      guestNetworking: "amd64",
    });
    const element = await mount(h.client, "/tickets?view=acquire");
    const form = element.querySelector(".acquire-form")!;
    const selection = form.querySelector<HTMLSelectElement>(
      '[aria-label="项目网络"]',
    )!;
    expect(selection.value).toBe("");
    await act(async () => {
      selection.value = "new";
      selection.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(form.querySelector('option[value="persistent"]')).toBeNull();
    expect(form.textContent).not.toContain("添加项目服务");
    const name = [...form.querySelectorAll("label")]
      .find((entry) => entry.textContent?.includes("网络名称"))!
      .querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(name, "Team");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit(element, ".acquire-form");
    const sent = h.calls.find(
      (c) => c.url === "/v1/tickets" && c.method === "POST",
    );
    expect(JSON.parse(sent?.body ?? "null")).toEqual({
      environment: { mode: "requirements", os: "linux" },
      network: { mode: "new", name: "Team", lifetime: "while_in_use" },
    });
  });
  it.each([
    ["arm64", "linux"],
    ["amd64", "windows"],
  ] as const)(
    "keeps a shared amd64 VM link blocked for %s %s images",
    async (imageArchitecture, vmOs) => {
      const h = harness({
        initiallyAuthenticated: true,
        projects: "shared",
        catalogTarget: true,
        vmImage: true,
        guestNetworking: "amd64",
        imageArchitecture,
        vmOs,
      });
      const element = await mount(
        h.client,
        "/tickets?view=acquire&nodeId=" +
          ids.node +
          "&kind=vm&networkId=" +
          ids.artifact,
      );
      const form = element.querySelector(".acquire-form")!;
      expect(form.textContent).toContain("清除项目网络选择");
      await submit(element, ".acquire-form");
      expect(
        h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
      ).toBe(false);
    },
  );

  it.each(["exact", "linuxVM", "image", "windows", "macos"])(
    "keeps the shared intent blocked for VM-only %s until explicitly cleared",
    async (scenario) => {
      const exact = scenario === "exact";
      const h = harness({
        initiallyAuthenticated: true,
        projects: "empty",
        catalogTarget: exact,
        vmImage: exact || scenario === "linuxVM" || scenario === "image",
      });
      const element = await mount(
        h.client,
        exact
          ? `/tickets?view=acquire&nodeId=${ids.node}&kind=vm&networkId=${ids.artifact}`
          : `/?networkId=${ids.artifact}`,
      );
      const form = element.querySelector(".acquire-form")!;
      if (scenario === "windows" || scenario === "macos") {
        await selectField(form, "操作系统", scenario);
      } else if (scenario === "image") {
        await selectField(form, "环境需求", "image");
        await selectField(form, "系统镜像", ids.image);
      }
      expect(form.textContent).toContain("虚拟机暂不支持项目网络");
      expect(form.querySelector('[aria-label="项目网络"]')).toBeNull();
      expect(form.querySelector(".primary-button:disabled")).not.toBeNull();
      await submit(element, ".acquire-form");
      expect(
        h.calls.some((c) => c.url === "/v1/tickets" && c.method === "POST"),
      ).toBe(false);
      await click(form, "清除项目网络选择");
      expect(form.querySelector('[aria-label="项目网络"]')).toBeNull();
      expect(form.querySelector(".primary-button:disabled")).toBeNull();
      await submit(element, ".acquire-form");
      const sent = h.calls.find(
        (c) => c.url === "/v1/tickets" && c.method === "POST",
      );
      expect(sent).toBeDefined();
      expect(JSON.parse(sent!.body!)).not.toHaveProperty("network");
    },
  );
  it("defaults to an independent project without extra input", async () => {
    const h = harness({ initiallyAuthenticated: true, projects: "empty" });
    const element = await mount(h.client, "/tickets?view=acquire");
    expect(element.textContent).toContain("自动（支持时新建容器项目网）");
    await submit(element, ".acquire-form");
    const sent = h.calls.find(
      (c) => c.url === "/v1/tickets" && c.method === "POST",
    );
    expect(JSON.parse(sent?.body ?? "null")).toEqual({
      environment: { mode: "requirements", os: "linux" },
    });
  });
  it.each(["shared", "legacy"] as const)(
    "shares only eligible project IDs (%s)",
    async (projects) => {
      const h = harness({
        initiallyAuthenticated: true,
        initialTicket: true,
        projects,
      });
      const element = await mount(h.client, "/tickets/" + ids.ticket);
      const detail = element.querySelector('[aria-label="Ticket 详情"]')!;
      expect(detail.textContent).toContain("Team");
      if (projects === "legacy") {
        expect(detail.textContent).not.toContain("复制项目网络链接");
        return;
      }
      await click(detail, "复制项目网络链接");
      expect(
        detail.querySelector<HTMLInputElement>('[aria-label="项目网络链接"]')
          ?.value,
      ).toBe(window.location.origin + "/?networkId=" + ids.artifact);
    },
  );
});
