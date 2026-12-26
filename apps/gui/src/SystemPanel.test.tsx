// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { HitchletClient } from "@hitchlet/sdk";
import { SystemPanel } from "./SystemPanel.js";
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
});
async function render(canWrite: boolean) {
  const client = new HitchletClient("https://controller.test");
  vi.spyOn(client.admin, "systemHealth").mockResolvedValue({
    admission: "paused",
    reason: "review",
    version: 1,
    disk: {
      availableMiB: 5000,
      lowWaterMiB: 1024,
      reserveMiB: 128,
      observedAtMs: 1,
    },
    recoveryRequired: false,
    recovery: null,
    runtimeDisks: [],
    offlineLeaseEnforcement: "unsupported",
  });
  vi.spyOn(client.admin, "backups").mockResolvedValue([]);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  roots.push(root);
  await act(async () =>
    root.render(<SystemPanel client={client} canWrite={canWrite} />),
  );
  await act(async () => {
    const details = element.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  return { element, client };
}
it("renders safe operational metadata and disables every write without permission", async () => {
  const { element } = await render(false);
  expect(element.textContent).toContain("管理员暂停");
  expect(
    [...element.querySelectorAll("button")].every((button) => button.disabled),
  ).toBe(true);
});
type AdminHealth = Awaited<ReturnType<HitchletClient["admin"]["systemHealth"]>>;
const adminHealth = (reason = "review"): AdminHealth => ({
  admission: "paused",
  reason,
  version: 1,
  disk: {
    availableMiB: 5000,
    lowWaterMiB: 1024,
    reserveMiB: 128,
    observedAtMs: 1,
  },
  recoveryRequired: false,
  recovery: null,
  runtimeDisks: [],
  offlineLeaseEnforcement: "unsupported",
});

async function openDetails(element: HTMLElement) {
  await act(async () => {
    const details = element.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
}

it("clears previous session metadata when the client changes", async () => {
  const first = new HitchletClient("https://controller.test");
  vi.spyOn(first.admin, "systemHealth").mockResolvedValue(
    adminHealth("old-health"),
  );
  vi.spyOn(first.admin, "backups").mockResolvedValue([]);
  const second = new HitchletClient("https://controller.test");
  let resolveHealth!: (value: AdminHealth) => void;
  const healthRead = new Promise<AdminHealth>((resolve) => {
    resolveHealth = resolve;
  });
  vi.spyOn(second.admin, "systemHealth").mockImplementation(() => healthRead);
  vi.spyOn(second.admin, "backups").mockResolvedValue([]);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  roots.push(root);
  await act(async () => root.render(<SystemPanel client={first} canWrite />));
  await openDetails(element);
  expect(element.textContent).toContain("old-health");
  await act(async () => root.render(<SystemPanel client={second} canWrite />));
  expect(element.textContent).not.toContain("old-health");
  expect(element.textContent).toContain("尚未读取");
  await act(async () => resolveHealth(adminHealth("new-health")));
  expect(element.textContent).toContain("new-health");
  expect(element.textContent).not.toContain("old-health");
});

it("ignores a previous session's in-flight refresh after the client changes", async () => {
  const first = new HitchletClient("https://controller.test");
  let resolveHealth!: (value: AdminHealth) => void;
  const healthRead = new Promise<AdminHealth>((resolve) => {
    resolveHealth = resolve;
  });
  vi.spyOn(first.admin, "systemHealth").mockImplementation(() => healthRead);
  vi.spyOn(first.admin, "backups").mockResolvedValue([]);
  const second = new HitchletClient("https://controller.test");
  vi.spyOn(second.admin, "systemHealth").mockResolvedValue(
    adminHealth("new-health"),
  );
  vi.spyOn(second.admin, "backups").mockResolvedValue([]);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  roots.push(root);
  await act(async () => root.render(<SystemPanel client={first} canWrite />));
  await openDetails(element);
  await act(async () => root.render(<SystemPanel client={second} canWrite />));
  expect(element.textContent).toContain("new-health");
  await act(async () => resolveHealth(adminHealth("old-health")));
  expect(element.textContent).toContain("new-health");
  expect(element.textContent).not.toContain("old-health");
});
