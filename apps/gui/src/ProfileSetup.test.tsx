// @vitest-environment jsdom
import { HitchletClient, type AuthenticatedPrincipal } from "@hitchlet/sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProfileSetup } from "./ProfileSetup.js";
import type { ManagementUI } from "./ManagementUI.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const principal: AuthenticatedPrincipal = {
  consumerId: id(1),
  role: "admin",
  scopes: ["tickets:read", "tickets:write", "tickets:revoke", "images:read"],
  source: "session",
};
type NetworkProfile = Awaited<
  ReturnType<HitchletClient["admin"]["networkProfiles"]>
>[number];
type StorageProfile = Awaited<
  ReturnType<HitchletClient["admin"]["inventory"]["storageProfiles"]>
>[number];
const roots: Array<{ root: Root; host: HTMLDivElement }> = [];

async function mount(client: HitchletClient) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push({ root, host });
  let keys = 0;
  const ui: ManagementUI = {
    client,
    principal,
    disabled: false,
    action: async (_label, work) => {
      keys += 1;
      await work(`profile-key-${keys}`);
      return true;
    },
  };
  await act(async () => {
    root.render(<ProfileSetup {...ui} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return host;
}

afterEach(async () => {
  for (const { root, host } of roots.splice(0)) {
    await act(async () => root.unmount());
    host.remove();
  }
});

function baseClient(
  networks: NetworkProfile[],
  storage: StorageProfile[] = [],
) {
  const client = new HitchletClient("https://profiles.test", {
    fetch: async () => Response.json([]),
  });
  vi.spyOn(client.admin, "networkProfiles").mockImplementation(
    async () => networks,
  );
  vi.spyOn(client.admin.inventory, "storageProfiles").mockResolvedValue(
    storage,
  );
  vi.spyOn(client.admin.management, "consumers").mockResolvedValue([
    {
      id: id(2),
      name: "team",
      kind: "human",
      role: "consumer",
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
        maxLeaseTtlSeconds: 60,
        maxLifetimeSeconds: 120,
        maxResources: { cpuMillis: 1, memoryMiB: 1, scratchMiB: 0 },
        defaultExpiryPolicyId: id(3),
      },
      version: 1,
      updatedAtMs: 1,
    },
  ]);
  vi.spyOn(client.admin, "profileRevisions").mockResolvedValue([]);
  vi.spyOn(client.admin.inventory, "installation").mockResolvedValue({
    installationId: id(4),
    controllerEpoch: 1,
    platformNetworkDeny: {
      revisionId: id(5),
      revision: 1,
      managementDenyRules: [],
      reason: "initial",
    },
  });
  return client;
}

function selectByLabel(host: HTMLElement, label: string) {
  const wrapper = [...host.querySelectorAll("label")].find((item) =>
    item.textContent?.trim().startsWith(label),
  );
  const select = wrapper?.querySelector("select");
  if (!select) throw new Error(`Missing select ${label}`);
  return select;
}

function inputByLabel(host: HTMLElement, label: string) {
  const wrapper = [...host.querySelectorAll("label")].find((item) =>
    item.textContent?.trim().startsWith(label),
  );
  const input = wrapper?.querySelector("input, textarea");
  if (!input) throw new Error(`Missing field ${label}`);
  return input as HTMLInputElement | HTMLTextAreaElement;
}

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function submitProfileForm(host: HTMLElement) {
  const form = host.querySelector<HTMLFormElement>("form");
  const button = form?.querySelector<HTMLButtonElement>(
    'button:not([type="button"])',
  );
  if (!form || !button) throw new Error("Profile form is missing");
  await act(async () => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("ProfileSetup revisions", () => {
  it("preserves host-scoped egress scope, filtered Docker mode and IPv6 on a revision and advances the edit baseline", async () => {
    const networkId = id(10);
    const initial: NetworkProfile = {
      id: networkId,
      name: "host-net",
      kind: "network",
      status: "active",
      currentRevisionId: id(11),
      version: 3,
      revision: 2,
      protocol: null,
      config: {
        tartMode: "trusted_nat",
        dockerMode: "filtered",
        allowedEgress: [
          {
            cidr: "203.0.113.10/32",
            protocol: "tcp",
            ports: [8443],
            destinationScope: "host",
          },
        ],
        allowedIngressSourceCidrs: ["192.0.2.0/24"],
        ipv6: "verified_equivalent",
      },
      secretVersionRef: null,
      createdAtMs: 1,
    };
    let current = initial;
    const client = baseClient([]);
    vi.mocked(client.admin.networkProfiles).mockImplementation(async () => [
      current,
    ]);
    const revise = vi
      .spyOn(client.admin.inventory, "reviseNetwork")
      .mockImplementation(async () => {
        current = {
          ...initial,
          version: 4,
          revision: 3,
        };
        return { id: networkId, revisionId: id(12), revision: 3, version: 4 };
      });
    const host = await mount(client);
    await choose(selectByLabel(host, "逻辑 Profile"), networkId);
    await submitProfileForm(host);

    const policy = {
      tartMode: "trusted_nat",
      dockerMode: "filtered",
      allowedEgress: [
        {
          cidr: "203.0.113.10/32",
          protocol: "tcp",
          ports: [8443],
          destinationScope: "host",
        },
      ],
      allowedIngressSourceCidrs: ["192.0.2.0/24"],
      ipv6: "verified_equivalent",
    };
    expect(revise).toHaveBeenNthCalledWith(
      1,
      networkId,
      { policy },
      3,
      "profile-key-1",
    );
    await submitProfileForm(host);
    expect(revise).toHaveBeenNthCalledWith(
      2,
      networkId,
      { policy },
      4,
      "profile-key-2",
    );
  });

  it("preserves Docker bridge mode when editing an existing network profile", async () => {
    const networkId = id(20);
    const client = baseClient([]);
    vi.mocked(client.admin.networkProfiles).mockResolvedValue([
      {
        id: networkId,
        name: "bridge-net",
        kind: "network",
        status: "active",
        currentRevisionId: id(21),
        version: 1,
        revision: 1,
        protocol: null,
        config: {
          dockerMode: "bridge",
          allowedEgress: [],
          allowedIngressSourceCidrs: [],
          ipv6: "disabled",
        },
        secretVersionRef: null,
        createdAtMs: 1,
      },
    ]);
    const revise = vi
      .spyOn(client.admin.inventory, "reviseNetwork")
      .mockResolvedValue({
        id: networkId,
        revisionId: id(22),
        revision: 2,
        version: 2,
      });
    const host = await mount(client);
    await choose(selectByLabel(host, "逻辑 Profile"), networkId);
    await submitProfileForm(host);
    expect(revise).toHaveBeenCalledWith(
      networkId,
      {
        policy: {
          tartMode: "trusted_nat",
          dockerMode: "bridge",
          allowedEgress: [],
          allowedIngressSourceCidrs: [],
          ipv6: "disabled",
        },
      },
      1,
      "profile-key-1",
    );
  });

  it("clears profile fields and secret references across kind changes and create-new selection", async () => {
    const networkId = id(30);
    const storageId = id(31);
    const secret = `secret:${"a".repeat(32)}`;
    const client = baseClient(
      [
        {
          id: networkId,
          name: "network-profile",
          kind: "network",
          status: "active",
          currentRevisionId: id(32),
          version: 1,
          revision: 1,
          protocol: null,
          config: {
            tartMode: "isolated",
            allowedEgress: [],
            allowedIngressSourceCidrs: ["192.0.2.0/24"],
            ipv6: "disabled",
          },
          secretVersionRef: null,
          createdAtMs: 1,
        },
      ],
      [
        {
          id: storageId,
          name: "storage-profile",
          kind: "storage",
          status: "active",
          currentRevisionId: id(33),
          version: 1,
          revision: 1,
          protocol: "nfs",
          config: {
            sourceRef: "/exports/team",
            allowedSubpaths: ["team-a"],
            allowedModes: ["read_only", "read_write"],
          },
          secretVersionRef: secret,
          createdAtMs: 1,
        },
      ],
    );
    const host = await mount(client);
    await choose(selectByLabel(host, "逻辑 Profile"), networkId);
    expect(inputByLabel(host, "名称").value).toBe("network-profile");
    await choose(selectByLabel(host, "Profile 类型"), "storage");
    expect(inputByLabel(host, "名称").value).toBe("");
    expect(inputByLabel(host, "管理员批准 sourceRef").value).toBe("");
    await choose(selectByLabel(host, "逻辑 Profile"), storageId);
    expect(inputByLabel(host, "名称").value).toBe("storage-profile");
    expect(inputByLabel(host, "固定 secret版本引用").value).toBe(secret);
    await choose(selectByLabel(host, "逻辑 Profile"), "");
    expect(inputByLabel(host, "名称").value).toBe("");
    expect(inputByLabel(host, "管理员批准 sourceRef").value).toBe("");
    expect(inputByLabel(host, "固定 secret版本引用").value).toBe("");
    expect(inputByLabel(host, "允许相对子路径").value).toBe("workspace");
    expect(selectByLabel(host, "存储协议").value).toBe("local");
  });
});

it("reads and revises the business exit without sending a Tart policy or leaking it to new profiles", async () => {
  const networkId = id(70);
  const policy = {
    dockerMode: "filtered",
    exit: "east",
    ipv6: "disabled",
    allowedIngressSourceCidrs: [],
    allowedEgress: [],
  };
  const client = baseClient([
    {
      id: networkId,
      name: "US build",
      kind: "network",
      status: "active",
      currentRevisionId: id(71),
      version: 1,
      revision: 1,
      protocol: null,
      config: policy,
      secretVersionRef: null,
      createdAtMs: 1,
    },
  ]);
  const revise = vi
    .spyOn(client.admin.inventory, "reviseNetwork")
    .mockResolvedValue({
      id: networkId,
      revisionId: id(72),
      revision: 2,
      version: 2,
    });
  const host = await mount(client);
  await choose(selectByLabel(host, "逻辑 Profile"), networkId);
  const field = inputByLabel(host, "指定公网出口");
  expect(field.value).toBe("east");
  expect(host.textContent).not.toContain("Tart VM 网络模式");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(field, "west");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field.checkValidity()).toBe(true);
  await submitProfileForm(host);
  expect(revise).toHaveBeenCalledWith(
    networkId,
    { policy: { ...policy, exit: "west" } },
    1,
    "profile-key-1",
  );
  await choose(selectByLabel(host, "逻辑 Profile"), "");
  expect(inputByLabel(host, "指定公网出口").value).toBe("");
  expect(host.textContent).toContain("Tart VM 网络模式");
});
