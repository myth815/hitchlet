// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  ComputeClientError,
  type AuthenticatedPrincipal,
  type HitchletClient,
  type ManagementTicketQuery,
} from "@hitchlet/sdk";
import { ManagementTickets } from "./ManagementTickets.js";
import { workspaceHref, workspaceRoute } from "./workspace-route.js";

const principal: AuthenticatedPrincipal = {
  consumerId: "operator",
  role: "operator",
  scopes: ["tickets:read", "tickets:revoke"],
  source: "session",
};

/** Builds the management fields displayed by this component. */
function ticket(id: string) {
  return {
    id,
    environmentId: `env-${id}`,
    consumerId: "tenant",
    phase: "ready",
    version: 1,
    pinnedImageVersionId: "image",
    acceptedRequest: {
      resources: {
        request: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        isolation: "shared_kernel",
      },
    },
    cleanupStatus: "not_needed",
    health: { state: "healthy", observedAt: null },
    scheduling: { reasonCodes: [] },
    cleanupBlockedResources: [],
    pinnedProfileRevisions: {
      networkProfileRevisionId: "network",
      storageProfileRevisionIds: [],
    },
  };
}

/** Builds a visible event scoped to the requested Ticket. */
function historyFor(id: string) {
  return {
    operations: [],
    events: [{ id: 1, occurredAtMs: 0, type: `timeline-${id}` }],
  };
}

it("restores managed Ticket list state and keeps detail reads tied to the selected ID", async () => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const list = vi.fn(async (_query: ManagementTicketQuery) => ({
    items: [ticket("a"), ticket("b")],
    nextCursor: "page-two",
    observedAtMs: 0,
  }));
  const read = vi.fn(async (id: string) => ticket(id));
  const timeline = vi.fn(async (id: string) => historyFor(id));
  const client = {
    admin: {
      management: {
        tickets: list,
        ticket: read,
        operations: async () => [],
        timeline,
      },
    },
  } as unknown as HitchletClient;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onUnauthorized = vi.fn();
  const navigate = (href: string) => {
    window.history.pushState(null, "", href);
    render();
  };
  const render = () =>
    root.render(
      <ManagementTickets
        client={client}
        principal={principal}
        disabled={false}
        action={async () => true}
        onUnauthorized={onUnauthorized}
        workspace={{
          route: workspaceRoute(window.location),
          navigate,
          onEnvironment: vi.fn(),
        }}
      />,
    );
  const button = (label: string): HTMLButtonElement => {
    const match = [...container.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === label,
    );
    if (!match) throw new Error(`Missing test button: ${label}`);
    return match;
  };
  let resolveLateA: (value: ReturnType<typeof ticket>) => void = () => {};
  let resolveTimelineB: (
    value: ReturnType<typeof historyFor>,
  ) => void = () => {};
  try {
    await act(async () =>
      navigate(
        workspaceHref("tickets", "a", { scope: "managed", phase: "ready" }),
      ),
    );
    expect(list).toHaveBeenLastCalledWith({ phase: "ready" });
    expect(container.textContent).toContain("timeline-a");

    await act(async () => {
      const phase = container.querySelector("select");
      if (!phase) throw new Error("Missing test phase filter");
      phase.value = "released";
      phase.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      button("应用筛选").form?.requestSubmit();
    });
    expect(window.location.pathname).toBe("/tickets/a");
    expect(window.location.search).toBe("?scope=managed&phase=released");
    expect(list).toHaveBeenLastCalledWith({ phase: "released" });
    expect(container.querySelector("[data-ticket-id='a']")).not.toBeNull();

    await act(async () => {
      button("下一页").click();
    });
    expect(new URLSearchParams(window.location.search).get("cursor")).toBe(
      "page-two",
    );
    expect(list).toHaveBeenLastCalledWith({
      phase: "released",
      cursor: "page-two",
    });

    read.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof ticket>>((resolve) => {
          resolveLateA = resolve;
        }),
    );
    await act(async () => {
      button("刷新快照").click();
    });
    timeline.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof historyFor>>((resolve) => {
          resolveTimelineB = resolve;
        }),
    );
    await act(async () => {
      navigate(
        workspaceHref("tickets", "b", { scope: "managed", phase: "ready" }),
      );
    });
    expect(container.textContent).not.toContain("timeline-a");
    expect(container.textContent).not.toContain("timeline-b");
    expect(
      container.querySelector("[data-ticket-id='b'] a")?.getAttribute("href"),
    ).toBe("/environments/env-b?scope=managed&show=all");
    await act(async () => {
      resolveTimelineB(historyFor("b"));
    });
    expect(container.textContent).toContain("timeline-b");
    await act(async () => {
      resolveLateA(ticket("a"));
    });
    expect(container.querySelector("[data-ticket-id='b']")).not.toBeNull();

    read.mockRejectedValueOnce(
      new ComputeClientError({
        code: "forbidden",
        message: "Ticket scope removed",
        statusCode: 403,
      }),
    );
    await act(async () => {
      button("刷新快照").click();
    });
    expect(container.querySelector("[data-ticket-id='b']")).toBeNull();
    expect(container.textContent).not.toContain("timeline-b");
    expect(container.textContent).toContain("Ticket scope removed");
    expect(onUnauthorized).not.toHaveBeenCalled();

    const expired = new ComputeClientError({
      code: "unauthorized",
      message: "Session expired",
      statusCode: 401,
    });
    read.mockRejectedValueOnce(expired);
    await act(async () => {
      button("刷新快照").click();
    });
    expect(onUnauthorized).toHaveBeenCalledWith(expired);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    window.history.replaceState(null, "", "/");
  }
});
