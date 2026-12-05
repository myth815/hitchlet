// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { HitchletClient, type EnvironmentView } from "@hitchlet/sdk";
import { LegacyEnvironmentLink } from "./LegacyEnvironmentLink.js";

const reactTestGlobal = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};
reactTestGlobal.IS_REACT_ACT_ENVIRONMENT = true;

const environmentId = "371bc50c-0793-459d-b822-a741441a3dd1";
const ticketId = "eaa3ee4e-356b-4b8f-af9f-35fe6970efcb";
const consumerId = "21657317-419c-4d4a-8ffc-232b5dcd33b2";
const oldHref = `/environments/${environmentId}?show=all`;
const time = "2026-12-06T12:00:00.000Z";
const environment: EnvironmentView = {
  id: environmentId,
  ticketId,
  ticketConsumerId: consumerId,
  ticketPhase: "released",
  name: "Previous environment",
  kind: "tenant",
  environmentType: "container",
  parentEnvironmentId: null,
  machineId: consumerId,
  nodeId: consumerId,
  poolId: null,
  runtimeId: null,
  provider: "portainer",
  architecture: "amd64",
  guestOs: "linux",
  generation: 1,
  desiredState: "absent",
  observedState: "absent",
  cleanupStatus: "complete",
  drainRequested: false,
  createdAt: time,
  updatedAt: time,
  networkMode: null,
  latestOperation: null,
  vsCodeMount: null,
  storage: [],
  lease: null,
  resources: null,
};

let root: Root | undefined;
afterEach(async () => {
  await act(() => root?.unmount());
  root = undefined;
});

async function renderLink(fetch: typeof globalThis.fetch) {
  const client = new HitchletClient("http://localhost", { fetch });
  const onResolved = vi.fn();
  const onUnauthorized = vi.fn();
  const element = document.createElement("div");
  window.history.replaceState(null, "", oldHref);
  root = createRoot(element);
  await act(() =>
    root?.render(
      <LegacyEnvironmentLink
        client={client}
        environmentId={environmentId}
        consumerId={consumerId}
        onResolved={onResolved}
        onUnauthorized={onUnauthorized}
      />,
    ),
  );
  return { element, onResolved, onUnauthorized };
}

it("keeps the original URL during an outage and resolves its Ticket on retry", async () => {
  let available = false;
  const fetch = vi.fn(async () =>
    available ? Response.json(environment) : Response.json({}, { status: 503 }),
  );
  const { element, onResolved } = await renderLink(fetch);
  expect(element.querySelector('[role="alert"]')).not.toBeNull();
  expect(location.pathname + location.search).toBe(oldHref);
  expect(onResolved).not.toHaveBeenCalled();

  available = true;
  await act(() => element.querySelector("button")?.click());
  expect(onResolved).toHaveBeenCalledExactlyOnceWith(ticketId);
  expect(element.querySelector('[role="alert"]')).toBeNull();
});

it("discards the old lookup after navigation before React unmounts it", async () => {
  let finishLookup: ((result: Response) => void) | undefined;
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finishLookup = resolve;
      }),
  );
  const { onResolved, onUnauthorized } = await renderLink(fetch);
  expect(finishLookup).toBeTypeOf("function");

  window.history.pushState(null, "", "/tickets");
  await act(() => finishLookup?.(Response.json(environment)));
  expect(onResolved).not.toHaveBeenCalled();
  expect(onUnauthorized).not.toHaveBeenCalled();
});

it.each([403, 404, 422])(
  "uses the same safe fallback for unavailable environment status %s",
  async (status) => {
    const fetch = vi.fn(async () => Response.json({}, { status }));
    const { onResolved, onUnauthorized } = await renderLink(fetch);
    expect(onResolved).toHaveBeenCalledExactlyOnceWith(null);
    expect(onUnauthorized).not.toHaveBeenCalled();
  },
);
