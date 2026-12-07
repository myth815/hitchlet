// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  EnvironmentAvailability,
  EnvironmentPhase,
  EnvironmentReturnProgress,
  HitchletClient,
  type EnvironmentView,
} from "@hitchlet/sdk";
import { TicketEnvironmentSection } from "./Environments.js";

const reactTestGlobal = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};
reactTestGlobal.IS_REACT_ACT_ENVIRONMENT = true;

const firstTicket = "088cb69f-87a7-4d1c-bc17-dd1a70981031";
const secondTicket = "86d79708-457a-4a8b-8b5f-d75220898cca";
const firstId = "2ccbe473-25f2-4a44-9e80-73ba61138bb4";
const secondId = "70769872-b456-4497-af8d-49de43be620c";
const referenceId = "8c352da8-46c2-4ed9-8799-fcde610b16cb";
const date = "2026-12-06T12:00:00.000Z";
let root: Root | undefined;
afterEach(async () => {
  await act(() => root?.unmount());
  root = undefined;
});

function allocation(
  id: string,
  ticketId: string,
  name: string,
  released: boolean,
): EnvironmentView {
  return {
    id,
    ticketId,
    ticketConsumerId: referenceId,
    ticketPhase: released ? "released" : "ready",
    name,
    kind: "tenant",
    environmentType: "container",
    parentEnvironmentId: null,
    machineId: referenceId,
    nodeId: referenceId,
    poolId: null,
    runtimeId: null,
    provider: "portainer",
    architecture: "amd64",
    guestOs: "linux",
    generation: 1,
    desiredState: released ? "absent" : "present",
    observedState: released ? "absent" : "running",
    cleanupStatus: released ? "complete" : "pending",
    lifecycle: {
      phase: released ? EnvironmentPhase.Released : EnvironmentPhase.Delivered,
      availability: released
        ? EnvironmentAvailability.Unavailable
        : EnvironmentAvailability.Available,
      returnProgress: released
        ? EnvironmentReturnProgress.Complete
        : EnvironmentReturnProgress.NotRequested,
    },
    drainRequested: false,
    createdAt: date,
    updatedAt: date,
    networkMode: null,
    latestOperation: {
      id: referenceId,
      kind: released ? "allocation.cleanup" : "allocation.provision",
      state: "succeeded",
      updatedAt: date,
    },
    vsCodeMount: {
      operationId: referenceId,
      digest: `sha256:${"a".repeat(64)}`,
      mountedAt: date,
      status: released ? "released" : "mounted",
    },
    storage: [{ mountPath: "/project", mode: "read_only" }],
    lease: null,
    resources: null,
  };
}

it("keeps the tool and environment state bound to the current Ticket and marks historical storage", async () => {
  const first = allocation(firstId, firstTicket, "First allocation", false);
  const second = allocation(secondId, secondTicket, "Second allocation", true);
  let replyFirst: ((response: Response) => void) | undefined;
  const fetch = vi.fn(async (input: URL | RequestInfo): Promise<Response> => {
    if (String(input).endsWith(firstId)) {
      return new Promise<Response>((resolve) => {
        replyFirst = resolve;
      });
    }
    return Response.json(second);
  });
  const client = new HitchletClient("http://localhost", { fetch });
  const element = document.createElement("div");
  root = createRoot(element);
  function render(ticketId: string, environmentId?: string): Promise<void> {
    return act(async () =>
      root?.render(
        <TicketEnvironmentSection
          client={client}
          ticketId={ticketId}
          environmentId={environmentId}
          refreshRevision={0}
          onUnauthorized={() => {}}
        />,
      ),
    );
  }

  await render(firstTicket);
  expect(element.textContent).toContain("暂无关联环境");
  expect(fetch).not.toHaveBeenCalled();
  await render(firstTicket, firstId);
  expect(element.textContent).toContain("正在读取环境");
  await render(secondTicket, secondId);
  expect(element.textContent).toContain("Second allocation");
  expect(element.textContent).toContain("VS Code 工具包 · 已释放");
  expect(element.textContent).toContain("归还前的存储配置");
  expect(element.textContent).toContain("/project · 只读");
  expect(element.textContent).not.toContain(referenceId);

  expect(replyFirst).toBeTypeOf("function");
  await act(() => replyFirst?.(Response.json(first)));
  expect(element.textContent).not.toContain("First allocation");
  expect(element.textContent).toContain("Second allocation");
  await render(firstTicket, secondId);
  expect(element.textContent).toContain("无法确认这个环境与当前 Ticket 的关联");
  expect(element.textContent).not.toContain("Second allocation");
});

it("uses the Environment lifecycle returned by the server for availability", async () => {
  const client = new HitchletClient("http://localhost", {
    fetch: async () =>
      Response.json({
        ...allocation(firstId, firstTicket, "First allocation", false),
        lifecycle: {
          phase: "delivered",
          availability: "unknown",
          returnProgress: "not_requested",
        },
      }),
  });
  const element = document.createElement("div");
  root = createRoot(element);
  await act(async () => {
    root?.render(
      <TicketEnvironmentSection
        client={client}
        ticketId={firstTicket}
        environmentId={firstId}
        refreshRevision={0}
        onUnauthorized={() => {}}
      />,
    );
  });
  expect(element.textContent).toContain("待查实");
});
