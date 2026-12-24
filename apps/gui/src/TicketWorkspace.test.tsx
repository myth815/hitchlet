// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type {
  AuthenticatedPrincipal,
  EnvironmentView,
  HitchletClient,
} from "@hitchlet/sdk";
import { errorText } from "./browser-session.js";
import { RecoveryPanel } from "./Panels.js";
import {
  useTicketWorkspace,
  TicketWorkspace,
  type TicketWorkspaceController,
  type TicketWorkspaceHealth,
} from "./ticket-workspace.js";
import { workspaceRoute } from "./workspace-route.js";

const reactTestGlobal = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};
reactTestGlobal.IS_REACT_ACT_ENVIRONMENT = true;

const ids = {
  consumer: "00000000-0000-4000-8000-000000000001",
  image: "00000000-0000-4000-8000-000000000002",
  network: "00000000-0000-4000-8000-000000000003",
  machine: "00000000-0000-4000-8000-000000000004",
  node: "00000000-0000-4000-8000-000000000005",
  ticket: "00000000-0000-4000-8000-000000000006",
  lease: "00000000-0000-4000-8000-000000000007",
  environment: "00000000-0000-4000-8000-000000000010",
  otherTicket: "00000000-0000-4000-8000-000000000015",
};
const at = "2026-10-19T00:00:00.000Z";
const amounts = { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 };
const principal: AuthenticatedPrincipal = {
  consumerId: ids.consumer,
  role: "consumer",
  scopes: ["tickets:read", "tickets:write"],
  source: "session",
};
const health: TicketWorkspaceHealth = {
  status: "ok",
  stage: "D05",
  executionMode: "simulator",
  recoveryState: "ready",
};
const storageKey = `hitchlet.prepared.v1.${ids.consumer}`;

function makeTicket(
  id: string = ids.ticket,
  phase: "queued" | "ready" | "releasing" | "released" = "ready",
  environmentId: string | null = null,
) {
  const ready = phase === "ready";
  const status =
    phase === "released"
      ? "closed"
      : phase === "releasing"
        ? "closing"
        : ready
          ? "ready"
          : "pending";
  return {
    id,
    environmentId,
    consumerId: ids.consumer,
    status,
    ...(status === "pending"
      ? { progress: phase === "queued" ? "queued" : "preparing" }
      : {}),
    phase,
    version: ready ? 1 : 2,
    pinnedImageVersionId: ids.image,
    terminalReason: phase === "released" ? "consumer_release" : null,
    reason: null,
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
    expiresAt: ready ? "2026-10-19T01:00:00.000Z" : null,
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
            version: ready ? 1 : 2,
            state: "active",
            claimBy: at,
            claimedAt: at,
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
            imageArtifactId: ids.image,
          },
    health: { state: "healthy", observedAt: at, reasonCodes: [] },
    scheduling: {
      checkedAt: at,
      reasonCodes: [],
      matchingNodeCount: 1,
      nextCheckAt: null,
    },
    renewalPending: null,
    cleanupBlockedResources: [],
    networkMode: "trusted_nat",
  };
}

function makeEnvironment(id: string, ticketId: string): EnvironmentView {
  return {
    id,
    ticketId,
    ticketConsumerId: ids.consumer,
    ticketPhase: "released",
    name: "Fixture environment",
    kind: "tenant",
    environmentType: "container",
    parentEnvironmentId: null,
    machineId: ids.machine,
    nodeId: ids.node,
    poolId: null,
    runtimeId: null,
    provider: "docker",
    architecture: "amd64",
    guestOs: "linux",
    generation: 1,
    desiredState: "absent",
    observedState: "absent",
    cleanupStatus: "complete",
    lifecycle: {
      phase: "released",
      availability: "unavailable",
      returnProgress: "complete",
    },
    drainRequested: false,
    createdAt: at,
    updatedAt: at,
    networkMode: null,
    latestOperation: null,
    storage: [],
    lease: null,
    resources: null,
  } as unknown as EnvironmentView;
}

function accessGrant(ticketId: string) {
  return {
    ticketId,
    leaseId: ids.lease,
    leaseVersion: 1,
    generation: 1,
    access: {
      protocol: "ssh",
      host: "fixture.invalid",
      port: 2222,
      username: "guest",
      hostKeyFingerprint: "SHA256:fixture",
      expiresAt: "2026-10-19T00:10:00.000Z",
    },
    authentication: {
      kind: "ephemeral_password",
      password: "short-secret",
    },
  };
}

function createClient(
  config: {
    tickets?: Record<string, ReturnType<typeof makeTicket>>;
    listItems?: readonly ReturnType<typeof makeTicket>[];
    nextCursor?: string | null;
    getImpl?: (id: string) => Promise<ReturnType<typeof makeTicket>>;
    beforeAccess?: () => Promise<void>;
  } = {},
) {
  const tickets: Record<string, ReturnType<typeof makeTicket>> = {
    ...(config.tickets ?? { [ids.ticket]: makeTicket() }),
  };
  const calls = {
    acquire: [] as {
      request: unknown;
      options: Record<string, unknown> | undefined;
    }[],
    end: [] as { id: string; options: unknown }[],
    access: [] as string[],
    resumeAccess: [] as unknown[],
    cleanup: [] as unknown[][],
  };
  let acquireSequence = 0;
  let accessSequence = 0;
  let preparedAtSend = "";
  const get = vi.fn((id: string) => {
    if (config.getImpl) return config.getImpl(id);
    const found = tickets[id];
    return Promise.resolve(found ?? { ...makeTicket(id), id });
  });
  const client = {
    images: {
      list: vi.fn(async () => ({
        items: [
          {
            id: ids.image,
            name: "Fixture image",
            description: "fixture",
            status: "published",
          },
        ],
      })),
    },
    tickets: {
      list: vi.fn(async () => ({
        items: config.listItems ?? Object.values(tickets),
        nextCursor: config.nextCursor ?? null,
      })),
      get,
      acquire: vi.fn(
        async (
          request: unknown,
          options?: {
            idempotencyKey?: string;
            onPrepared?: (command: unknown) => Promise<void>;
          },
        ) => {
          acquireSequence += 1;
          const key =
            options?.idempotencyKey ?? `acquire-key-${acquireSequence}`;
          calls.acquire.push({
            request,
            options: options as Record<string, unknown> | undefined,
          });
          if (options?.onPrepared)
            await options.onPrepared({
              schemaVersion: 1,
              contract: "consumer",
              kind: "acquire",
              idempotencyKey: key,
              request,
            });
          if (!options?.idempotencyKey)
            preparedAtSend = sessionStorage.getItem(storageKey) ?? "";
          const id = options?.idempotencyKey
            ? ids.ticket
            : `00000000-0000-4000-8000-${String(100 + acquireSequence).padStart(12, "0")}`;
          return { ticket: { ...makeTicket(id), id } };
        },
      ),
      end: vi.fn(
        async (
          id: string,
          options?: {
            idempotencyKey?: string;
            onPrepared?: (command: unknown) => Promise<void>;
          },
        ) => {
          calls.end.push({ id, options });
          if (options?.onPrepared)
            await options.onPrepared({
              schemaVersion: 1,
              contract: "consumer",
              kind: "end",
              idempotencyKey: options.idempotencyKey ?? "end-key",
              ticketId: id,
              request: { desiredState: "closed" },
            });
          const ended = makeTicket(id, "released");
          tickets[id] = ended;
          return ended;
        },
      ),
    },
    ticketCapabilities: {
      getAccess: vi.fn(
        async (
          id: string,
          options?: { onPrepared?: (command: unknown) => Promise<void> },
        ) => {
          await config.beforeAccess?.();
          accessSequence += 1;
          if (options?.onPrepared)
            await options.onPrepared({
              schemaVersion: 1,
              kind: "access",
              idempotencyKey: `access-key-${accessSequence}`,
              ticketId: id,
              request: { generation: 1 },
            });
          calls.access.push(id);
          return accessGrant(id);
        },
      ),
      resumeAccess: vi.fn(async (command: { ticketId: string }) => {
        calls.resumeAccess.push(command);
        return accessGrant(command.ticketId);
      }),
    },
    environments: {
      get: vi.fn(async (id: string) =>
        makeEnvironment(id, tickets[id]?.id ?? ids.ticket),
      ),
    },
    leaseMonitoring: {
      read: vi.fn(async () => ({
        state: "off",
        enabled: false,
        available: false,
        intervalSeconds: 5,
        retentionDays: 7,
        latestAtMs: null,
        cpuLimitMillis: null,
      })),
      history: vi.fn(async () => ({ samples: [], events: [] })),
    },
    ticketEvidence: {
      cleanupProof: vi.fn(async (...args: unknown[]) => {
        calls.cleanup.push(args);
        return { cleanupOperationId: "cleanup-operation-1" };
      }),
    },
  };
  return {
    client: client as unknown as HitchletClient,
    calls,
    get,
    preparedAtSend: () => preparedAtSend,
  };
}

interface HarnessApi {
  current?: TicketWorkspaceController;
}

function Harness({
  client,
  api,
  tenantOnly = true,
  view = "tickets",
  healthError = "",
  healthValue = health,
}: {
  client: HitchletClient;
  api: HarnessApi;
  tenantOnly?: boolean;
  view?: string;
  healthError?: string;
  healthValue?: TicketWorkspaceHealth | null;
}) {
  const [route, setRoute] = React.useState(() =>
    workspaceRoute(window.location),
  );
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");
  const [refreshRevision, setRefreshRevision] = React.useState(0);
  const [, setTick] = React.useState(0);
  const sessionEpoch = React.useRef(0);
  const principalRef = React.useRef<AuthenticatedPrincipal | null>(principal);
  principalRef.current = principal;
  const navigate = React.useCallback((href: string) => {
    if (window.location.pathname + window.location.search !== href)
      window.history.pushState(null, "", href);
    setRoute(workspaceRoute(window.location));
  }, []);
  const replaceRoute = React.useCallback((href: string) => {
    window.history.replaceState(null, "", href);
    setRoute(workspaceRoute(window.location));
  }, []);
  React.useEffect(() => {
    const read = () => setRoute(workspaceRoute(window.location));
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  const captureError = React.useCallback((failure: unknown) => {
    setError(errorText(failure));
  }, []);
  const renderEpoch = sessionEpoch.current;
  const safeError = React.useCallback(
    (failure: unknown) => {
      if (
        renderEpoch === sessionEpoch.current &&
        principalRef.current?.consumerId === principal.consumerId
      )
        captureError(failure);
    },
    [captureError, renderEpoch],
  );
  const workspace = useTicketWorkspace({
    client,
    principal,
    route,
    view,
    navigate,
    replaceRoute,
    acquireHref: "/tickets?view=acquire",
    sessionEpoch,
    principalRef,
    health: healthValue,
    healthError,
    tenantOnly,
    refreshRevision,
    safeError,
    captureError,
    setNotice,
    setError,
    onRefreshRevision: () => setRefreshRevision((value) => value + 1),
  });
  api.current = workspace;
  return (
    <>
      <button
        type="button"
        data-action="reset"
        onClick={() => workspace.resetWorkspace()}
      >
        reset
      </button>
      <button
        type="button"
        data-action="bump-epoch"
        onClick={() => {
          sessionEpoch.current += 1;
          setTick((value) => value + 1);
        }}
      >
        bump epoch
      </button>
      <button
        type="button"
        data-action="acquire"
        onClick={() =>
          void workspace.acquire({
            image: { imageId: ids.image, alias: "latest" },
            resources: amounts,
            networkProfileId: ids.network,
          } as Parameters<TicketWorkspaceController["acquire"]>[0])
        }
      >
        acquire
      </button>
      <p data-testid="notice">{notice}</p>
      <p data-testid="error">{error}</p>
      <p data-testid="images">
        {workspace.images.map((image) => image.id).join(",")}
      </p>
      <p data-testid="can-operate">{String(workspace.canOperate)}</p>
      <RecoveryPanel
        commands={workspace.commands}
        busy={!!workspace.busy}
        onResume={(command) => void workspace.resumeCommand(command)}
      />
      <TicketWorkspace workspace={workspace} />
    </>
  );
}

let root: Root | undefined;
afterEach(async () => {
  await act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

async function mountHarness(
  client: HitchletClient,
  options: {
    href?: string;
    tenantOnly?: boolean;
    view?: string;
    healthError?: string;
    healthValue?: TicketWorkspaceHealth | null;
  } = {},
) {
  window.history.replaceState(null, "", options.href ?? "/tickets");
  const api: HarnessApi = {};
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <Harness
        client={client}
        api={api}
        {...(options.tenantOnly === undefined
          ? {}
          : { tenantOnly: options.tenantOnly })}
        {...(options.view === undefined ? {} : { view: options.view })}
        {...(options.healthError === undefined
          ? {}
          : { healthError: options.healthError })}
        {...(options.healthValue === undefined
          ? {}
          : { healthValue: options.healthValue })}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  const button = (label: string): HTMLButtonElement => {
    const match = [...container.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === label,
    );
    if (!match) throw new Error(`Missing button: ${label}`);
    return match;
  };
  const action = (name: string): HTMLButtonElement => {
    const match = container.querySelector<HTMLButtonElement>(
      `button[data-action='${name}']`,
    );
    if (!match) throw new Error(`Missing action: ${name}`);
    return match;
  };
  return { container, api, button, action };
}

it("loads tickets, shows access in memory, and clears tenant state on reset", async () => {
  const mock = createClient();
  const { container, api, button, action } = await mountHarness(mock.client, {
    href: `/tickets/${ids.ticket}`,
  });
  expect(container.querySelector("[aria-label='Ticket 列表']")).not.toBeNull();
  expect(
    container.querySelector(`[data-ticket-id='${ids.ticket}']`),
  ).not.toBeNull();
  expect(
    container.querySelector("[data-testid='can-operate']")?.textContent,
  ).toBe("true");
  expect(container.querySelector("[data-testid='images']")?.textContent).toBe(
    ids.image,
  );
  expect(sessionStorage.getItem(storageKey)).toBeNull();

  await act(async () => {
    button("获取访问材料").click();
  });
  expect(container.querySelector(".access-card")?.textContent).toContain(
    "short-secret",
  );
  expect(
    container.querySelector("[data-testid='notice']")?.textContent,
  ).toContain("访问材料仅在本页内存显示 60 秒");
  expect(sessionStorage.getItem(storageKey)).toBe("[]");
  expect(container.textContent).not.toContain("待恢复操作");

  await act(async () => {
    button("隐藏").click();
  });
  expect(container.querySelector(".access-card")).toBeNull();
  expect(api.current?.grant).toBeNull();

  await act(async () => {
    action("reset").click();
  });
  expect(
    container.querySelector(`[data-ticket-id='${ids.ticket}']`),
  ).toBeNull();
  expect(container.textContent).toContain("还没有 Ticket");
  expect(container.textContent).not.toContain("待恢复操作");
  expect(container.querySelector("[data-testid='images']")?.textContent).toBe(
    "",
  );
  expect(api.current?.tickets).toEqual([]);
  expect(api.current?.commands).toEqual([]);
  expect(api.current?.busy).toBe("");
});

it("hides access material from memory after 60 seconds", async () => {
  const mock = createClient();
  const { container, button } = await mountHarness(mock.client, {
    href: `/tickets/${ids.ticket}`,
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => {
    button("获取访问材料").click();
  });
  expect(container.querySelector(".access-card")?.textContent).toContain(
    "short-secret",
  );
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(container.querySelector(".access-card")).toBeNull();
  expect(container.textContent).not.toContain("short-secret");
});

it("discards stale reads across Ticket selection and session epoch changes", async () => {
  let deferredDetail:
    | ((value: ReturnType<typeof makeTicket>) => void)
    | undefined;
  let deferNextGet = false;
  const first = makeTicket(ids.ticket);
  const second = makeTicket(ids.otherTicket);
  const mock = createClient({
    tickets: { [ids.ticket]: first, [ids.otherTicket]: second },
    getImpl: (id) =>
      deferNextGet
        ? new Promise((resolve) => {
            deferNextGet = false;
            deferredDetail = resolve;
          })
        : Promise.resolve(id === ids.otherTicket ? second : first),
  });
  const { container, api, action } = await mountHarness(mock.client, {
    href: `/tickets/${ids.ticket}`,
  });
  expect(
    container.querySelector(`[data-ticket-id='${ids.ticket}']`),
  ).not.toBeNull();

  deferNextGet = true;
  await act(async () => {
    void api.current?.refreshDetail(ids.ticket);
  });
  expect(deferredDetail).toBeTypeOf("function");
  await act(async () => {
    window.history.pushState(null, "", `/tickets/${ids.otherTicket}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(
    container.querySelector(`[data-ticket-id='${ids.otherTicket}']`),
  ).not.toBeNull();
  await act(async () => {
    deferredDetail?.({
      ...first,
      status: "failed",
      terminalReason: "admin_revoke",
    });
  });
  expect(
    container.querySelector("[data-ticket-id]")?.getAttribute("data-ticket-id"),
  ).toBe(ids.otherTicket);
  expect(container.textContent).not.toContain("管理员撤销");

  deferNextGet = true;
  await act(async () => {
    void api.current?.refreshDetail(ids.otherTicket);
  });
  expect(deferredDetail).toBeTypeOf("function");
  await act(async () => {
    action("bump-epoch").click();
  });
  await act(async () => {
    deferredDetail?.({
      ...second,
      status: "failed",
      terminalReason: "admin_revoke",
    });
  });
  expect(
    container.querySelector("[data-ticket-id]")?.getAttribute("data-ticket-id"),
  ).toBe(ids.otherTicket);
  expect(container.textContent).not.toContain("管理员撤销");
});

it("restores a saved acquire command and saves a new acquire before sending", async () => {
  const saved = {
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
  sessionStorage.setItem(
    storageKey,
    JSON.stringify([{ command: saved, savedAt: at }]),
  );
  const mock = createClient();
  const { container, action, button } = await mountHarness(mock.client, {
    href: "/tickets",
  });
  expect(container.textContent).toContain("恢复原操作");
  await act(async () => {
    button("恢复原操作").click();
  });
  expect(mock.calls.acquire[0]?.options).toEqual({
    idempotencyKey: "original-idempotency-key",
  });
  expect(mock.calls.acquire[0]?.request).toEqual(saved.request);
  expect(sessionStorage.getItem(storageKey)).toBe("[]");
  expect(
    container.querySelector("[data-testid='notice']")?.textContent,
  ).toContain("已取得原请求的服务端结果。");
  expect(window.location.pathname).toBe(`/tickets/${ids.ticket}`);

  await act(async () => {
    action("acquire").click();
  });
  expect(mock.calls.acquire).toHaveLength(2);
  expect(mock.preparedAtSend()).toContain("acquire-key-2");
  expect(sessionStorage.getItem(storageKey)).toBe("[]");
  expect(
    container.querySelector("[data-testid='notice']")?.textContent,
  ).toContain("申请已受理；准备环境状态以服务端 Ticket 为准。");
});

it("confirms end before sending the original request", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const mock = createClient();
  const { container, button } = await mountHarness(mock.client, {
    href: `/tickets/${ids.ticket}`,
  });
  await act(async () => {
    button("归还环境").click();
  });
  expect(confirm).toHaveBeenCalledWith(
    "确认已保存所需数据并归还环境？Hitchlet 将回收临时资源。",
  );
  expect(mock.calls.end).toHaveLength(0);
  confirm.mockReturnValue(true);
  await act(async () => {
    button("归还环境").click();
  });
  expect(mock.calls.end).toHaveLength(1);
  expect(mock.calls.end[0]?.id).toBe(ids.ticket);
  expect(sessionStorage.getItem(storageKey)).toBe("[]");
  expect(
    container.querySelector("[data-testid='notice']")?.textContent,
  ).toContain("Ticket 已结束。");
});

it("reads cleanup evidence for a released Ticket", async () => {
  const released = makeTicket(ids.ticket, "released", ids.environment);
  const cleanupMock = createClient({
    tickets: { [ids.ticket]: released },
  });
  const { container, button } = await mountHarness(cleanupMock.client, {
    href: `/tickets/${ids.ticket}`,
  });
  expect(container.textContent).toContain("读取归还证明");
  await act(async () => {
    button("读取归还证明").click();
  });
  expect(cleanupMock.calls.cleanup).toHaveLength(1);
  expect(cleanupMock.calls.cleanup[0]?.[1]).toEqual({
    leaseId: ids.lease,
    generation: 1,
    expected: { allocationId: ids.environment },
  });
  expect(container.textContent).toContain("已核实资源回收");
});
