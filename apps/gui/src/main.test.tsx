// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "./App.js";
import { HealthPanel, LoginPanel } from "./Panels.js";
import { HitchletClient } from "@hitchlet/sdk";
import type {
  AuthenticatedPrincipal,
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
      allowedProviders: ["portainer"],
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
            provider: "portainer",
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

function harness(
  options: {
    initialTicket?: boolean;
    initiallyAuthenticated?: boolean;
    beforeEnvironment?: () => Promise<void>;
    beforeLogout?: () => Promise<void>;
    beforeMe?: () => Promise<void>;
    beforeIssueCredential?: (request: number) => Promise<void>;
    networkMode?: TicketView["networkMode"];
    claimedAt?: string | null;
    prepared?: unknown;
    authPrincipal?: AuthenticatedPrincipal;
    renewalPending?: TicketView["renewalPending"];
    accessFingerprint?: string | null;
    beforeAccess?: () => Promise<void>;
    otherTicketId?: string;
    recoveryState?: "ready" | "recovering" | "unavailable";
    malformedReleaseResponse?: boolean;
    rejectedRenewal?: boolean;
    renewalHttpStatus?: number;
  } = {},
) {
  let authPrincipal = options.authPrincipal ?? principal;
  let authenticated = options.initiallyAuthenticated ?? false;
  let force401 = false;
  let currentTicket = options.initialTicket
    ? ticket(
        "ready",
        options.claimedAt === undefined ? null : options.claimedAt,
        options.renewalPending ?? null,
        options.networkMode,
      )
    : ticket("ready", at, options.renewalPending ?? null);
  let releasingPolls = 0;
  let credentialRequests = 0;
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
        stage: "D05",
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
    if (url.pathname === "/v1/auth/session" && init?.method === "POST") {
      authenticated = true;
      document.cookie = "hitchlet_csrf=csrf-token; path=/";
      return response(authPrincipal, 201, {
        "X-CSRF-Token": "csrf-token",
      });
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
    if (options.beforeIssueCredential && url.pathname === "/v1/admin/consumers")
      return response([
        {
          id: ids.consumer,
          name: "验收租客",
          role: "consumer",
          kind: "human",
          status: "active",
          authorization: {
            imageIds: [],
            nodeIds: [],
            networkProfileIds: [],
            storageProfileIds: [],
          },
          quota: {
            maxQueuedTickets: 1,
            maxActiveTickets: 1,
            maxLeaseTtlSeconds: 900,
            maxLifetimeSeconds: 900,
            maxResources: amounts,
            defaultExpiryPolicyId: ids.image,
          },
          version: 1,
          updatedAtMs: Date.now(),
        },
      ]);
    if (
      options.beforeIssueCredential &&
      [
        "/v1/admin/policies",
        "/v1/nodes",
        "/v1/network-profiles",
        "/v1/admin/image-versions",
        "/v1/storage-profiles",
      ].includes(url.pathname)
    )
      return response([]);
    if (
      options.beforeIssueCredential &&
      url.pathname === "/v1/admin/credentials" &&
      init?.method === "POST"
    ) {
      const request = ++credentialRequests;
      await options.beforeIssueCredential(request);
      return response(
        {
          consumerId: ids.consumer,
          credentialId: ids.node,
          token: `fixture-issued-${request}-${"x".repeat(32)}`,
        },
        201,
      );
    }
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
            architectures: ["amd64"],
            platforms: [
              {
                kind: "container",
                architecture: "amd64",
                guestOs: "linux",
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
        networks: [
          {
            id: ids.network,
            name: "授权测试网络",
            revisionId: ids.network,
            revision: 1,
          },
        ],
        nodes: [],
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
            provider: "portainer",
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
        provider: "portainer",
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
        vsCodeMount: {
          operationId: ids.artifact,
          digest: `sha256:${"a".repeat(64)}`,
          mountedAt: at,
          status: currentTicket.phase === "released" ? "released" : "mounted",
        },
        storage: [{ mountPath: "/workspace", mode: "read_write" }],
      };
      if (url.pathname !== "/v1/environments") {
        await options.beforeEnvironment?.();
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
          ticket: currentTicket,
          idempotencyKey: headers.get("Idempotency-Key"),
        },
        202,
      );
    }
    if (url.pathname.includes("/renewals/"))
      return response(
        {
          id: "00000000-0000-4000-8000-000000000008",
          leaseId: ids.lease,
          proposedVersion: 2,
          proposedExpiresAt: "2026-10-19T02:00:00.000Z",
          isInitialClaim: true,
          decisionDeadline: "2026-12-20T00:01:00.000Z",
          createdAt: at,
          updatedAt: at,
          state: "rejected",
          reasonCode: "quota_changed",
          confirmedReceipt: null,
        },
        200,
      );
    if (
      url.pathname === `/v1/tickets/${ids.ticket}` &&
      init?.method !== "POST"
    ) {
      if (currentTicket.phase === "releasing" && releasingPolls++ > 0)
        currentTicket = ticket("released", at);
      return response(currentTicket);
    }
    if (
      options.otherTicketId &&
      url.pathname === `/v1/tickets/${options.otherTicketId}`
    )
      return response({
        ...currentTicket,
        id: options.otherTicketId,
        environmentId: null,
      });
    if (url.pathname.endsWith("/renew") && init?.method === "POST") {
      if (options.renewalHttpStatus)
        return response(
          {
            error: {
              code: "forbidden",
              message: "forbidden",
              details: {},
              retryable: false,
              requestId: ids.ticket,
            },
          },
          options.renewalHttpStatus,
        );
      if (options.rejectedRenewal)
        return response(
          {
            outcome: "pending",
            renewal: {
              id: "00000000-0000-4000-8000-000000000008",
              leaseId: ids.lease,
              proposedVersion: 2,
              proposedExpiresAt: "2026-10-19T02:00:00.000Z",
              isInitialClaim: true,
              decisionDeadline: "2026-12-20T00:01:00.000Z",
              createdAt: at,
              updatedAt: at,
              state: "pending",
              reasonCode: null,
              confirmedReceipt: null,
            },
            location: `/v1/tickets/${ids.ticket}/renewals/00000000-0000-4000-8000-000000000008`,
            lastConfirmedExpiresAt: at,
          },
          202,
        );
      currentTicket = ticket("ready", at);
      return response({
        renewalId: "00000000-0000-4000-8000-000000000008",
        ticketId: ids.ticket,
        generation: 1,
        leaseId: ids.lease,
        leaseVersion: 2,
        claimedAt: at,
        expiresAt: "2026-10-19T02:00:00.000Z",
        renewUntil: "2026-10-20T00:00:00.000Z",
        offlineEnforcement: "not_guaranteed",
        guardAcknowledgementId: null,
      });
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
    if (url.pathname.endsWith("/release") && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toMatchObject({
        reclaimable: true,
        generation: 1,
      });
      currentTicket = ticket("releasing", at);
      if (options.malformedReleaseResponse)
        return new Response("{", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      return response(currentTicket);
    }
    if (url.pathname.endsWith("/cancel") && init?.method === "POST") {
      currentTicket = ticket("releasing", at);
      return response(currentTicket);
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
    nextPrincipal: (value: AuthenticatedPrincipal) => {
      authPrincipal = value;
    },
    expire: () => {
      force401 = true;
    },
  };
}

const roots: Root[] = [];
async function mount(client: HitchletClient, href = "/tickets") {
  window.history.replaceState(null, "", href);
  const element = document.createElement("div");
  const root = createRoot(element);
  roots.push(root);
  await act(async () => {
    root.render(<App client={client} />);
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
  it("distinguishes initial connection and session loading from empty data and errors", async () => {
    const element = document.createElement("div");
    const root = createRoot(element);
    roots.push(root);
    await act(async () => {
      root.render(
        <>
          <HealthPanel health={null} error="" />
          <LoginPanel token="" onToken={() => {}} onSubmit={() => {}} loading />
        </>,
      );
    });
    expect(element.textContent).toContain("正在连接控制器");
    expect(element.textContent).toContain("正在恢复会话");
    expect(element.textContent).not.toContain("连接不可用");
    expect(element.textContent).not.toContain("还没有环境");
    expect(element.querySelector("input")).toBeNull();
  });

  it("opens the renter's Ticket list and preserves an application draft across navigation", async () => {
    const h = harness();
    const element = await mount(h.client, "/");
    await enter(element, "粘贴一次性显示的 token", "local-test-only");
    await submit(element, ".login-card form");
    const nav = element.querySelector("nav[aria-label='主导航']")!;
    const active = () => nav.querySelector("[aria-current=page]")?.textContent;
    expect(
      [...nav.querySelectorAll("a")].map((link) => link.textContent),
    ).toEqual(["我的 Ticket"]);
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
    await click(element, "可行性预检");
    await click(nav, "我的 Ticket");
    expect(form.closest("[hidden]")).not.toBeNull();
    await click(element, "申请环境");
    expect(
      (form.querySelector(".primary-button") as HTMLButtonElement).disabled,
    ).toBe(false);
    await submit(element, ".acquire-form");
    expect(active()).toBe("我的 Ticket");
    expect(location.pathname).toBe(`/tickets/${ids.ticket}`);
    expect(element.textContent).toContain("正在等待匹配与容量");
    expect(
      h.calls.filter((c) => c.url === "/v1/tickets" && c.method === "POST"),
    ).toHaveLength(1);
  });

  it("opens the original Ticket and its inline tools from a renter's old environment link", async () => {
    const h = harness({ initialTicket: true });
    const environmentHref = `/environments/${ids.environment}`;
    const ticketHref = `/tickets/${ids.ticket}`;
    const element = await mount(h.client, environmentHref);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    expect(location.pathname).toBe(ticketHref);
    const ticket = element.querySelector(`[data-ticket-id='${ids.ticket}']`)!;
    const equipment = ticket.querySelector("[aria-label='环境与工具']")!;
    expect(equipment.getAttribute("data-environment-id")).toBe(ids.environment);
    expect(equipment.textContent).toContain("VS Code");
    expect(equipment.textContent).toContain("已挂载");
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

  it("keeps the current Ticket after a delayed legacy environment lookup completes", async () => {
    const otherTicketId = "00000000-0000-4000-8000-000000000016";
    let finishEnvironment!: () => void;
    const h = harness({
      initialTicket: true,
      otherTicketId,
      beforeEnvironment: () =>
        new Promise<void>((resolve) => {
          finishEnvironment = resolve;
        }),
    });
    const element = await mount(h.client, `/environments/${ids.environment}`);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    expect(finishEnvironment).toBeTypeOf("function");

    await act(async () => {
      history.pushState(null, "", `/tickets/${otherTicketId}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(
      element.querySelector(`[data-ticket-id='${otherTicketId}']`),
    ).not.toBeNull();
    await act(async () => finishEnvironment());
    expect(location.pathname).toBe(`/tickets/${otherTicketId}`);
    expect(
      element.querySelector(`[data-ticket-id='${otherTicketId}']`),
    ).not.toBeNull();
    expect(
      element.querySelector(`[data-environment-id='${ids.environment}']`),
    ).toBeNull();
  });

  it("opens managed environments for a restored administrator and retains environment and Ticket links", async () => {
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
    ).toEqual(["环境", "Ticket"]);
    expect(
      element.querySelector("a[href='/environments?view=topology']"),
    ).not.toBeNull();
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
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "获取接用材料");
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

  it("removes issued credentials on switch and discards a late admin issuance reply", async () => {
    let finishIssue: (() => void) | undefined;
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
      beforeIssueCredential: async (request) => {
        if (request === 2)
          await new Promise<void>((resolve) => {
            finishIssue = resolve;
          });
      },
    });
    const element = await mount(h.client, "/environments?view=maintenance");
    await click(element, "消费者与配额");
    const target = element.querySelector<HTMLSelectElement>(
      '[aria-label="消费者政策管理"] select',
    )!;
    await act(async () => {
      target.value = ids.consumer;
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(element, "为该身份显式签发角色权限 token");
    const receipt = () =>
      element.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="新控制 token"]',
      );
    expect(receipt()?.value).toContain("fixture-issued-1");
    await click(element, "为该身份显式签发角色权限 token");
    expect(finishIssue).toBeTypeOf("function");

    await click(element, "退出");
    expect(receipt()).toBeNull();
    h.nextPrincipal(principal);
    await enter(element, "粘贴一次性显示的 token", "consumer-session");
    await submit(element, ".login-card form");
    await act(async () => finishIssue?.());

    expect(location.pathname).toBe("/tickets");
    expect(element.querySelector('nav[aria-label="管理页面"]')).toBeNull();
    expect(receipt()).toBeNull();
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
    await click(element, "获取接用材料");
    expect(finishAccess).toHaveLength(1);
    await click(element, "退出");
    await enter(element, "粘贴一次性显示的 token", "replacement-session");
    await submit(element, ".login-card form");
    await act(async () => {
      history.pushState(null, "", `/tickets/${otherTicketId}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await click(element, "获取接用材料");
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
    expect(element.textContent).toContain("纳管环境");
    const switchStart = h.calls.length;
    blockMe = true;
    h.nextPrincipal(principal);
    await act(async () => {
      document.cookie = "hitchlet_csrf=replacement-fixture; path=/";
      window.dispatchEvent(new Event("focus"));
    });

    expect(finishMe).toBeTypeOf("function");
    expect(element.textContent).not.toContain("纳管环境");
    expect(element.querySelector(".login-card input")).toBeNull();
    await act(async () => finishMe?.());

    expect(location.pathname + location.search).toBe("/tickets");
    const nav = element.querySelector('nav[aria-label="主导航"]')!;
    expect(
      [...nav.querySelectorAll("a")].map((link) => link.textContent),
    ).toEqual(["我的 Ticket"]);
    expect(
      h.calls.slice(switchStart).some(({ method }) => method === "DELETE"),
    ).toBe(false);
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
    await enter(element, "粘贴一次性显示的 token", "admin-session");
    await submit(element, ".login-card form");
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
      await click(element, i % 2 ? "Ticket 与操作" : "总览");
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
    await enter(element, "粘贴一次性显示的 token", "consumer-session");
    const callStartAsTenant = h.calls.length;
    await submit(element, ".login-card form");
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
  it("labels Portainer mode and keeps the offline-lease limitation visible", async () => {
    const element = document.createElement("div");
    const root = createRoot(element);
    roots.push(root);
    await act(async () => {
      root.render(
        <HealthPanel
          health={{
            status: "ok",
            stage: "D05",
            executionMode: "portainer",
            recoveryState: "ready",
          }}
          error=""
        />,
      );
    });
    expect(element.textContent).toContain("Portainer");
    expect(element.textContent).toContain("离线租约强制执行不受支持");
  });

  it("labels Tart mode and keeps the offline-lease limitation visible", async () => {
    const element = document.createElement("div");
    const root = createRoot(element);
    roots.push(root);
    await act(async () => {
      root.render(
        <HealthPanel
          health={{
            status: "ok",
            stage: "D05",
            executionMode: "tart",
            recoveryState: "ready",
          }}
          error=""
        />,
      );
    });
    expect(element.textContent).toContain("Tart");
    expect(element.textContent).not.toContain("Portainer Docker");
    expect(element.textContent).toContain("离线租约强制执行不受支持");
  });

  it("prioritizes a failed health refresh over stale ready data and recovers on reconnect", async () => {
    const element = document.createElement("div");
    const root = createRoot(element);
    roots.push(root);
    const healthy = {
      status: "ok" as const,
      stage: "D05" as const,
      executionMode: "portainer" as const,
      recoveryState: "ready" as const,
    };
    await act(async () => {
      root.render(<HealthPanel health={healthy} error="" />);
    });
    expect(element.textContent).toContain("运行正常");

    await act(async () => {
      root.render(<HealthPanel health={healthy} error="请求超时" />);
    });
    expect(element.textContent).toContain("连接不可用");
    expect(element.textContent).toContain("观测未知");
    expect(element.textContent).not.toContain("运行正常");
    expect(element.textContent).not.toContain("Portainer Docker");

    await act(async () => {
      root.render(<HealthPanel health={healthy} error="" />);
    });
    expect(element.textContent).toContain("运行正常");
    expect(element.textContent).toContain("Portainer");
  });

  it("allows ticket writers across admin/consumer roles and blocks viewers", async () => {
    const admin = harness({
      authPrincipal: { ...principal, role: "admin", scopes: ["tickets:write"] },
    });
    const adminElement = await mount(admin.client);
    await enter(adminElement, "粘贴一次性显示的 token", "token");
    await submit(adminElement, ".login-card form");
    await click(adminElement, "申请环境");
    await click(adminElement, "可行性预检");
    const adminAcquire = adminElement.querySelector(
      ".acquire-form .primary-button",
    ) as HTMLButtonElement;
    expect(adminAcquire.disabled).toBe(false);
    expect(adminElement.textContent).toContain("admin · 00000000");

    const viewer = harness({
      authPrincipal: { ...principal, role: "viewer", scopes: ["tickets:read"] },
    });
    const viewerElement = await mount(viewer.client);
    await enter(viewerElement, "粘贴一次性显示的 token", "token");
    await submit(viewerElement, ".login-card form");
    await click(viewerElement, "申请环境");
    const viewerAcquire = viewerElement.querySelector(
      ".acquire-form .primary-button",
    ) as HTMLButtonElement;
    expect(viewerAcquire.disabled).toBe(true);
    expect(viewerElement.textContent).toContain("没有 Ticket 写权限");
  });

  it("restores the cookie session, clears the entered token and redirects after a 401", async () => {
    const h = harness();
    const element = await mount(h.client);
    expect(element.textContent).toContain("登录 Hitchlet");
    await enter(element, "粘贴一次性显示的 token", "test-bearer-secret");
    await submit(element, ".login-card form");
    expect(element.textContent).toContain("consumer · 00000000");
    expect(element.querySelector("input[type=password]")).toBeNull();
    expect(
      sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "",
    ).not.toContain("test-bearer-secret");
    const loginCall = h.calls.find(
      (item) => item.url === "/v1/auth/session" && item.method === "POST",
    );
    expect(loginCall?.headers.get("Authorization")).toBe(
      "Bearer test-bearer-secret",
    );
    expect(loginCall?.headers.get("Cookie")).toBeNull();
    const me = h.calls.find((item) => item.url === "/v1/auth/me");
    expect(me).toBeDefined();
    // An authenticated GET that later returns 401 expires the UI session without releasing tickets.
    const oldRoot = roots.pop()!;
    await act(async () => {
      oldRoot.unmount();
    });
    const refreshed = await mount(h.client);
    expect(refreshed.textContent).toContain("consumer · 00000000");
    h.expire();
    await click(refreshed, "刷新列表");
    expect(refreshed.textContent).toContain("登录 Hitchlet");
    expect(
      h.calls.filter(
        (item) => item.url === "/v1/tickets" && item.method === "POST",
      ),
    ).toHaveLength(0);
  });

  it("saves a prepared acquire command before the first POST and submits once", async () => {
    const h = harness();
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "申请环境");
    await click(element, "可行性预检");
    await submit(element, ".acquire-form");
    const call = h.calls.find(
      (item) => item.url === "/v1/tickets" && item.method === "POST",
    );
    expect(call?.preparedAtSend).toBeTruthy();
    expect(JSON.parse(call!.preparedAtSend!)[0].command.kind).toBe("acquire");
    expect(JSON.parse(call!.body!)).toMatchObject({
      image: { versionId: ids.image },
      networkProfileId: ids.network,
      resources: { cpuMillis: 1000, memoryMiB: 2048, scratchMiB: 2048 },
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
        kind: "release",
        idempotencyKey: `pending-${index}`,
        ticketId: ids.ticket,
        request: { reclaimable: true },
      },
      savedAt: at,
    }));
    const h = harness({ prepared: saved[0] });
    sessionStorage.setItem(
      `hitchlet.prepared.v1.${ids.consumer}`,
      JSON.stringify(saved),
    );
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "申请环境");
    await click(element, "可行性预检");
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
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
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

  it("keeps the original write command when a successful response is unreadable", async () => {
    const h = harness({ initialTicket: true, malformedReleaseResponse: true });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "环境就绪");
    const acknowledgement = [
      ...element.querySelectorAll("input[type=checkbox]"),
    ].find((input) =>
      input.closest("label")?.textContent?.includes("同意删除这个临时环境"),
    ) as HTMLInputElement;
    await act(async () => acknowledgement.click());
    await click(element, "确认归还并删除");

    const saved = JSON.parse(
      sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "[]",
    );
    expect(saved).toHaveLength(1);
    expect(saved[0].command).toMatchObject({
      kind: "release",
      ticketId: ids.ticket,
      request: { reclaimable: true, generation: 1 },
    });
    expect(element.textContent).toContain("INVALID_RESPONSE");
    expect(
      h.calls.filter((item) => item.url.endsWith("/release")),
    ).toHaveLength(1);
  });

  it("clears a prepared renewal only after an explicit rejected poll result", async () => {
    const h = harness({ initialTicket: true, rejectedRenewal: true });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "环境就绪");
    await click(element, "首次接用 / Claim");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 600)));

    expect(element.textContent).toContain(
      "The original renewal proposal was rejected.",
    );
    expect(
      JSON.parse(
        sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "[]",
      ),
    ).toEqual([]);
    expect(h.calls.filter((item) => item.url.endsWith("/renew"))).toHaveLength(
      1,
    );
  });

  it("retains a prepared renewal after an HTTP refusal that cannot settle an earlier attempt", async () => {
    const h = harness({ initialTicket: true, renewalHttpStatus: 403 });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "环境就绪");
    await click(element, "首次接用 / Claim");

    const saved = JSON.parse(
      sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "[]",
    );
    expect(saved).toHaveLength(1);
    expect(saved[0].command.kind).toBe("renew");
    expect(element.textContent).toContain("forbidden");
  });

  it("requires one clear release acknowledgement, exposes access briefly and waits for released", async () => {
    const h = harness({ initialTicket: true, networkMode: "trusted_nat" });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "环境就绪");
    expect(element.textContent).toContain(
      "受信任 NAT：可访问网络资源，不提供强网络隔离",
    );
    expect(element.textContent).toContain("技术健康只说明");
    await click(element, "首次接用 / Claim");
    expect(element.textContent).toContain("首次接用已确认");
    const releaseButton = [...element.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("确认归还并删除"),
    ) as HTMLButtonElement;
    expect(releaseButton.disabled).toBe(true);
    await click(element, "获取接用材料");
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
      JSON.parse(
        sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`) ?? "[]",
      ),
    ).toEqual([]);
    expect(
      sessionStorage.getItem(`hitchlet.prepared.v1.${ids.consumer}`),
    ).not.toContain("short-secret");
    const checks = [...element.querySelectorAll("input[type=checkbox]")].filter(
      (input) =>
        input.closest("label")?.textContent?.includes("同意删除这个临时环境"),
    ) as HTMLInputElement[];
    expect(checks).toHaveLength(1);
    expect(element.textContent).toContain(
      "我已保存需要保留的数据，同意删除这个临时环境及未保存的数据",
    );
    await act(async () => {
      checks.forEach((input) => input.click());
    });
    await click(element, "确认归还并删除");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });
    expect(h.calls.some((item) => item.url.endsWith("/release"))).toBe(true);
    expect(
      h.calls.some(
        (item) =>
          item.url.endsWith("/release") &&
          JSON.parse(item.body ?? "{}").reclaimable === true,
      ),
    ).toBe(true);
    expect(element.textContent).toContain("服务端已确认环境释放");
    expect(element.textContent).toContain("已释放");
    expect(element.querySelector(".access-card")).toBeNull();
    expect(element.textContent).not.toContain("short-secret");
    expect(element.textContent).not.toContain("fixtureHostKeyFingerprint");
  });

  it("allows an authorized consumer to submit durable cancel intent while recovery is unavailable", async () => {
    const h = harness({ initialTicket: true, recoveryState: "unavailable" });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "环境就绪");
    const cancel = [...element.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("取消 Ticket"),
    ) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await click(element, "取消 Ticket");
    expect(h.calls.some((item) => item.url.endsWith("/cancel"))).toBe(true);
    expect(element.textContent).toContain("取消请求已受理");
  });

  it("allows an authorized consumer to submit durable release intent while recovery is unavailable", async () => {
    const h = harness({ initialTicket: true, recoveryState: "unavailable" });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "环境就绪");
    const checks = [
      ...element.querySelectorAll("input[type=checkbox]"),
    ] as HTMLInputElement[];
    await act(async () => checks.forEach((input) => input.click()));
    const release = [...element.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("确认归还并删除"),
    ) as HTMLButtonElement;
    expect(release.disabled).toBe(false);
    await click(element, "确认归还并删除");
    expect(h.calls.some((item) => item.url.endsWith("/release"))).toBe(true);
    expect(element.textContent).toContain("归还已请求，环境正在回收");
  });

  it("shows an unavailable SSH host fingerprint explicitly and renders pending renewal deadlines without claiming success", async () => {
    const pending = {
      renewalId: "00000000-0000-4000-8000-000000000010",
      proposedLeaseVersion: 2,
      proposedExpiresAt: "2026-10-19T02:00:00.000Z",
      lastConfirmedExpiresAt: "2026-10-19T01:00:00.000Z",
      decisionDeadline: "2026-10-19T00:05:00.000Z",
    };
    const h = harness({
      initialTicket: true,
      claimedAt: at,
      renewalPending: pending,
      accessFingerprint: null,
    });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "环境就绪");

    expect(element.textContent).toContain("续租待裁决 · 尚未延期");
    expect(element.textContent).toContain(
      "续租提案仍在裁决；原租期截止仍有效。等待原提案裁决后刷新详情。",
    );
    expect(element.textContent).toContain("候选 Lease 版本：v2");
    expect(element.textContent).toContain("当前已确认截止");
    expect(element.textContent).toContain("候选截止（尚未生效）");
    expect(element.textContent).toContain(
      "最后确认期限仍以当前租约到期时间为准",
    );
    expect(element.textContent).toContain(
      new Date(pending.lastConfirmedExpiresAt).toLocaleString("zh-CN"),
    );
    expect(element.textContent).toContain(
      new Date(pending.proposedExpiresAt).toLocaleString("zh-CN"),
    );
    expect(element.textContent).toContain(
      new Date(pending.decisionDeadline).toLocaleString("zh-CN"),
    );
    const renewButton = [...element.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("手动续租"),
    ) as HTMLButtonElement;
    expect(renewButton.disabled).toBe(true);

    await click(element, "获取接用材料");
    expect(element.textContent).toContain(
      "SSH 主机指纹：服务未提供（不可据此验证主机身份）",
    );
    expect(h.calls.some((item) => item.url.endsWith("/renew"))).toBe(false);
  });

  it("does not allow initial claim while its renewal proposal is pending", async () => {
    const pending: NonNullable<TicketView["renewalPending"]> = {
      renewalId: "00000000-0000-4000-8000-000000000010",
      proposedLeaseVersion: 2,
      proposedExpiresAt: "2026-10-19T02:00:00.000Z",
      lastConfirmedExpiresAt: "2026-10-19T01:00:00.000Z",
      decisionDeadline: "2026-10-19T00:05:00.000Z",
    };
    const h = harness({ initialTicket: true, renewalPending: pending });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "环境就绪");

    expect(element.textContent).toContain("续租提案仍在裁决；原租期截止仍有效");
    const claimButton = [...element.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("首次接用 / Claim"),
    ) as HTMLButtonElement;
    expect(claimButton.disabled).toBe(true);
    expect(
      h.calls.some(
        (item) => item.url.endsWith("/claim") || item.url.endsWith("/renew"),
      ),
    ).toBe(false);
  });

  it("resumes a saved command with its exact original key and body", async () => {
    const command = {
      schemaVersion: 1,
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
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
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

  it("keeps refreshes read-only and clears polling timers on unmount", async () => {
    const h = harness({ initialTicket: true });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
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
    expect(element.querySelector(".login-card input")).not.toBeNull();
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
    ).toBe("我的 Ticket");
  });

  it("logs out the session without cancelling or releasing any Ticket", async () => {
    const h = harness({ initialTicket: true });
    const element = await mount(h.client);
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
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
    await enter(element, "粘贴一次性显示的 token", "token");
    await submit(element, ".login-card form");
    await click(element, "管理");
    await click(element, "验证、机器与系统维护");
    const section = [...element.querySelectorAll(".admin-card")].find((n) =>
      n.textContent?.includes("验证用授权挂载（可选）"),
    )!;
    expect(section.querySelector("fieldset")!.disabled).toBe(failed);
  },
);
