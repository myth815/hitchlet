// @vitest-environment jsdom
import { HitchletClient, type AuthenticatedPrincipal } from "@hitchlet/sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NetworkProtection } from "./NetworkProtection.js";
import type { ManagementUI } from "./ManagementUI.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const principal: AuthenticatedPrincipal = {
  consumerId: id(1),
  role: "admin",
  scopes: ["tickets:read", "tickets:write", "tickets:revoke"],
  source: "session",
};
const roots: Array<{ root: Root; host: HTMLDivElement }> = [];

afterEach(async () => {
  for (const { root, host } of roots.splice(0)) {
    await act(async () => root.unmount());
    host.remove();
  }
});

function fieldByLabel<T extends HTMLElement>(host: HTMLElement, label: string) {
  const wrapper = [...host.querySelectorAll("label")].find((item) =>
    item.textContent?.trim().startsWith(label),
  );
  const field = wrapper?.querySelector("input, select, textarea");
  if (!field) throw new Error(`Missing field ${label}`);
  return field as T;
}

describe("NetworkProtection", () => {
  it("trims the management CIDR and saves the draft with its original revision", async () => {
    const revisionId = id(10);
    const client = new HitchletClient("https://network.test", {
      fetch: async () => Response.json([]),
    });
    const installation = {
      installationId: id(11),
      controllerEpoch: 1,
      platformNetworkDeny: {
        revisionId,
        revision: 2,
        managementDenyRules: [],
        reason: "initial",
      },
    };
    vi.spyOn(client.admin.inventory, "installation").mockResolvedValue(
      installation,
    );
    const update = vi
      .spyOn(client.admin.inventory, "updateNetworkDeny")
      .mockResolvedValue(installation);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push({ root, host });
    const ui: ManagementUI = {
      client,
      principal,
      disabled: false,
      action: async (_label, work) => {
        await work("network-key");
        return true;
      },
    };
    await act(async () => {
      root.render(<NetworkProtection {...ui} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const cidr = fieldByLabel<HTMLInputElement>(host, "管理 CIDR");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(cidr, " 192.0.2.10/32 ");
      cidr.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "加入保护草案")
        ?.click(),
    );
    const reason = fieldByLabel<HTMLInputElement>(host, "变更理由");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(reason, "protect management");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "按草案原revision保存")
        ?.click(),
    );
    expect(update).toHaveBeenCalledWith(
      {
        expectedRevisionId: revisionId,
        rules: [{ cidr: "192.0.2.10/32", protocol: "any", ports: "any" }],
        reason: "protect management",
      },
      "network-key",
    );
  });
});
