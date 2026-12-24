// @vitest-environment jsdom
import { HitchletClient, type RemoteTarget } from "@hitchlet/sdk";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  DeviceRemoteDesktop,
  DeviceRemoteSessions,
  LeaseRemoteSessions,
} from "./DeviceRemoteDesktop.js";
import { dateLabel } from "./format.js";
import { RemoteWorkspace } from "./RemoteWorkspace.js";
import { connectRemote } from "./remote-clients.js";
import { workspaceHref, workspaceRoute } from "./workspace-route.js";

vi.mock("./remote-clients.js", () => ({ connectRemote: vi.fn() }));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("opens shortcuts, focuses the exact device session, and keeps only active sessions in its list", async () => {
  const device: RemoteTarget = {
    id: "a1d486bf-4432-490b-94d8-e38b4fd1658c",
    kind: "device",
    name: "Ubuntu",
    protocols: ["ssh", "vnc"],
  };
  const other: RemoteTarget = {
    id: "9b2a1289-ddb9-4ec3-8e64-1c7d9d7b72dc",
    kind: "lease",
    name: "租约",
    protocols: ["ssh"],
  };
  const { remote } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  vi.spyOn(remote, "targets").mockResolvedValue([device, other]);
  vi.spyOn(remote, "desktopConfiguration").mockResolvedValue({
    protocol: "vnc",
    setupProtocol: "vnc",
  });
  vi.spyOn(remote, "close").mockResolvedValue(undefined);
  let seq = 0;
  const open = vi.spyOn(remote, "open").mockImplementation(async () => ({
    id: String(++seq),
  }));
  type Connect = Parameters<typeof connectRemote>[1];
  const channels = new Map<string, Connect>();
  vi.mocked(connectRemote).mockImplementation(async (_protocol, options) => {
    channels.set(options.session.id, options);
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  function Workbench() {
    const [page, navigate] = useState("/environments");
    const url = new URL(page, window.location.origin);
    const route = workspaceRoute(url);
    const isRemote = route.page === "remote";
    return (
      <RemoteWorkspace
        client={remote}
        visible={isRemote}
        initialTarget={route.remoteTarget}
        initialProtocol={route.remoteProtocol}
        autoConnect={route.remoteAutoConnect}
        onNewShortcutConsumed={() => navigate("/remote")}
      >
        {isRemote ? (
          <>
            <span data-current-route>{page}</span>
            <button onClick={() => navigate("/environments")}>设备页</button>
          </>
        ) : (
          <DeviceRemoteSessions
            client={remote}
            machineId={device.id}
            navigate={navigate}
            canOpen
          />
        )}
      </RemoteWorkspace>
    );
  }
  async function click(label: string) {
    const button = [...host.querySelectorAll<HTMLElement>("button, a")].find(
      (item) =>
        !item.closest("[hidden]") &&
        (item.textContent?.trim() === label ||
          item.getAttribute("aria-label") === label),
    );
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  }
  const sessions = () => [
    ...host.querySelectorAll('[aria-label="已打开的会话"] li'),
  ];
  try {
    await act(async () => root.render(<Workbench />));
    expect(sessions()).toHaveLength(0);
    expect(
      [
        ...host.querySelectorAll(
          '[aria-label="远程入口"] .device-remote-entry-name',
        ),
      ].map((item) => item.textContent),
    ).toEqual(["SSH", "VNC"]);

    const firstStart = "2026-12-11T07:00:01.000Z";
    vi.setSystemTime(new Date(firstStart));
    await click("新建 SSH 会话");
    expect(host.querySelector("[data-current-route]")?.textContent).toBe(
      "/remote",
    );
    expect(open).toHaveBeenCalledExactlyOnceWith({
      kind: "device",
      id: device.id,
      protocol: "ssh",
    });
    await click("设备页");
    expect(sessions()[0]?.textContent).toContain("正在连接");
    await act(async () => channels.get("1")!.connected());
    expect(sessions()[0]?.textContent).toContain("已连接");

    const secondStart = "2026-12-11T07:00:04.000Z";
    vi.setSystemTime(new Date(secondStart));
    await click("新建 SSH 会话");
    expect(host.querySelector("[data-current-route]")?.textContent).toBe(
      "/remote",
    );
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith({
      kind: "device",
      id: device.id,
      protocol: "ssh",
    });
    await act(async () => channels.get("2")!.connected());
    await click("新建连接");
    const picker = host.querySelector<HTMLSelectElement>(
      ".hitchlet-remote select",
    )!;
    await act(async () => {
      picker.value = "lease:" + other.id;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click("连接");
    await act(async () => channels.get("3")!.connected());
    await click("设备页");

    expect(sessions().map((row) => row.textContent)).toEqual([
      "SSH · " + dateLabel(firstStart) + "已连接",
      "SSH · " + dateLabel(secondStart) + "已连接",
    ]);
    expect(
      sessions().map((row) => row.querySelector("time")?.dateTime),
    ).toEqual([firstStart, secondStart]);
    await act(async () => sessions()[1]?.querySelector("button")?.click());
    const activeTab = host.querySelector(
      '.hitchlet-remote-tab[data-active="true"] button',
    );
    expect(activeTab?.textContent).toBe(
      "Ubuntu · SSH · " + dateLabel(secondStart),
    );
    expect(activeTab?.querySelector("time")?.dateTime).toBe(secondStart);
    expect(open).toHaveBeenCalledTimes(3);
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          `[aria-label="关闭会话 · Ubuntu · SSH · ${dateLabel(secondStart)}"]`,
        )
        ?.click(),
    );
    await click("设备页");
    expect(
      sessions().map((row) => row.querySelector("time")?.dateTime),
    ).toEqual([firstStart]);
    await act(async () => channels.get("1")!.closed(true));
    expect(sessions()).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it.each<["vnc" | "rdp" | null, string[]]>([
  [null, ["SSH"]],
  ["vnc", ["SSH", "VNC"]],
  ["rdp", ["SSH", "RDP"]],
])(
  "shows only SSH and the available graphical protocol in the heading (%s)",
  async (graphical, labels) => {
    const client = new HitchletClient(window.location.origin, {
      auth: { kind: "cookie", csrfToken: () => "" },
    });
    vi.spyOn(client.remote, "desktopConfiguration").mockResolvedValue({
      protocol: graphical,
      setupProtocol: graphical,
    });
    const navigate = vi.fn();
    const host = document.createElement("div");
    const root = createRoot(host);
    const id = "a1d486bf-4432-490b-94d8-e38b4fd1658c";
    try {
      await act(async () =>
        root.render(
          <DeviceRemoteSessions
            client={client.remote}
            machineId={id}
            navigate={navigate}
            canOpen
          />,
        ),
      );
      const heading = host.querySelector("h3")!;
      expect(heading.textContent).toBe("远程控制");
      const buttons = [...heading.parentElement!.querySelectorAll("button")];
      expect(buttons.map((button) => button.textContent)).toEqual(labels);
      for (const button of buttons) {
        await act(async () => button.click());
        expect(navigate).toHaveBeenLastCalledWith(
          workspaceHref("remote", null, {
            target: "device:" + id,
            protocol: button.textContent!.toLowerCase(),
            connect: "new",
          }),
        );
      }
    } finally {
      await act(async () => root.unmount());
      vi.restoreAllMocks();
    }
  },
);

it.each([
  ["linux", "vnc"],
  ["windows", "rdp"],
] as const)(
  "configures %s desktop and uses the existing %s workspace",
  async (os, protocol) => {
    const { remote } = new HitchletClient(window.location.origin, {
      auth: { kind: "cookie", csrfToken: () => "" },
    });
    const id = "a1d486bf-4432-490b-94d8-e38b4fd1658c";
    const load = vi.spyOn(remote, "desktopConfiguration").mockResolvedValue({
      protocol: null,
      setupProtocol: protocol,
    });
    const enable = vi
      .spyOn(remote, "enableDesktop")
      .mockResolvedValue({ protocol, state: "ready" });
    const navigate = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <DeviceRemoteDesktop
            client={remote}
            machineId={id}
            os={os}
            navigate={navigate}
            disabled={false}
          />,
        ),
      );
      expect(load).toHaveBeenCalledExactlyOnceWith(id);
      expect(host.textContent).toContain("未开通");
      expect(host.querySelector("input")).toBeNull();
      await act(async () => host.querySelector("button")!.click());
      expect(enable).toHaveBeenCalledExactlyOnceWith(id);
      expect(host.textContent).toContain("已开通");
      expect(host.querySelector("button")).toBeNull();
      await act(async () => host.querySelector("a")!.click());
      expect(navigate).toHaveBeenCalledExactlyOnceWith(
        workspaceHref("remote", null, {
          target: "device:" + id,
          protocol,
          connect: "new",
        }),
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.restoreAllMocks();
    }
  },
);

it("shows the Mac sharing steps while leaving setup available", async () => {
  const { remote } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  vi.spyOn(remote, "desktopConfiguration").mockResolvedValue({
    protocol: null,
    setupProtocol: "vnc",
    reason: "macos_screen_sharing",
  });
  vi.spyOn(remote, "enableDesktop").mockResolvedValue({
    protocol: "vnc",
    state: "manual",
    reason: "macos_account_access",
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <DeviceRemoteDesktop
          client={remote}
          machineId="00000000-0000-4000-8000-000000000001"
          os="macos"
          navigate={vi.fn()}
          disabled={false}
        />,
      ),
    );
    expect(host.textContent).toContain("系统设置 → 通用 → 共享");
    const setup = host.querySelector("button")!;
    expect(setup.disabled).toBe(false);
    await act(async () => setup.click());
    expect(host.textContent).toContain("为该账户勾选观察和控制");
    expect(host.querySelector("button")?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

it("groups the seven desktops and opens an unopened lease directly on the selected desktop", async () => {
  const { remote } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  const ticketId = "a1d486bf-4432-490b-94d8-e38b4fd1658c";
  vi.spyOn(remote, "targets").mockResolvedValue([]);
  vi.spyOn(remote, "leaseServices").mockResolvedValue([
    { protocol: "ssh", state: "closed", issue: null },
    {
      protocol: "vnc",
      state: "closed",
      issue: null,
      desktops: [
        "plasma",
        "lxqt",
        "basic",
        "gnome",
        "xfce",
        "mate",
        "cinnamon",
      ],
    },
  ]);
  const open = vi.spyOn(remote, "open").mockResolvedValue({ id: ticketId });
  vi.spyOn(remote, "close").mockResolvedValue(undefined);
  const host = document.createElement("div");
  const root = createRoot(host);
  function Workbench() {
    const [href, navigate] = useState("/environments");
    const route = workspaceRoute(new URL(href, window.location.origin));
    return (
      <RemoteWorkspace
        client={remote}
        visible={route.page === "remote"}
        initialTarget={route.remoteTarget}
        initialProtocol={route.remoteProtocol}
        initialDesktop={route.remoteDesktop}
        autoConnect={route.remoteAutoConnect}
        onNewShortcutConsumed={() => navigate("/remote")}
      >
        <LeaseRemoteSessions
          client={remote}
          ticketId={ticketId}
          navigate={navigate}
          connected
        />
      </RemoteWorkspace>
    );
  }
  try {
    await act(async () => root.render(<Workbench />));
    const groups = [
      ...host.querySelectorAll(".device-remote-entry-list > div"),
    ];
    expect(
      groups.map((group) => group.querySelector("dt")?.textContent),
    ).toEqual(["命令行", "基础版", "进阶版", "高级版", "豪华版"]);
    expect(
      groups.map((group) =>
        [...group.querySelectorAll("button")].map((item) => item.textContent),
      ),
    ).toEqual([
      ["SSH"],
      ["Openbox"],
      ["LXQt", "Xfce", "MATE"],
      ["Cinnamon", "GNOME"],
      ["KDE Plasma"],
    ]);
    await act(async () => groups[4]?.querySelector("button")?.click());
    expect(open).toHaveBeenCalledExactlyOnceWith({
      kind: "lease",
      id: ticketId,
      protocol: "vnc",
      desktop: "plasma",
    });
    expect(host.querySelector(".hitchlet-remote-tab")?.textContent).toContain(
      "VNC · KDE Plasma",
    );
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

it("unloads the active desktop from its row while keeping all the desktop choices", async () => {
  const { remote } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  const ticketId = "a1d486bf-4432-490b-94d8-e38b4fd1658c";
  vi.spyOn(remote, "targets").mockResolvedValue([]);
  vi.spyOn(remote, "leaseServices").mockResolvedValue([
    {
      protocol: "vnc",
      state: "ready",
      issue: null,
      desktop: "xfce",
      desktops: ["basic", "xfce"],
    },
  ]);
  const unload = vi.spyOn(remote, "changeLeaseService").mockResolvedValue([
    {
      protocol: "vnc",
      state: "closed",
      issue: null,
      desktops: ["basic", "xfce"],
    },
  ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  const navigate = vi.fn();
  try {
    await act(async () =>
      root.render(
        <LeaseRemoteSessions
          client={remote}
          ticketId={ticketId}
          navigate={navigate}
          connected
        />,
      ),
    );
    const active = host.querySelector<HTMLButtonElement>(
      '[aria-label="卸载 Xfce"]',
    );
    expect(active).not.toBeNull();
    await act(async () => active?.click());
    expect(unload).toHaveBeenCalledExactlyOnceWith(
      ticketId,
      "vnc",
      false,
      "xfce",
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(host.querySelector(".device-remote-active")).toBeNull();
    expect(
      [...host.querySelectorAll(".device-remote-entry-name")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["Openbox", "Xfce"]);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

it("drops desktop setup feedback from the previous device and ignores its late response", async () => {
  const { remote } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  const firstId = "00000000-0000-4000-8000-000000000001";
  const secondId = "00000000-0000-4000-8000-000000000002";
  vi.spyOn(remote, "desktopConfiguration").mockResolvedValue({
    protocol: null,
    setupProtocol: "vnc",
  });
  let finishSecond:
    | ((value: Awaited<ReturnType<typeof remote.enableDesktop>>) => void)
    | undefined;
  const enable = vi.spyOn(remote, "enableDesktop").mockImplementation((id) => {
    if (id === firstId)
      return Promise.resolve({ protocol: "vnc", state: "unsupported" });
    return new Promise((resolve) => {
      finishSecond = resolve;
    });
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (machineId: string) =>
    act(async () =>
      root.render(
        <DeviceRemoteDesktop
          client={remote}
          machineId={machineId}
          os="linux"
          navigate={vi.fn()}
          disabled={false}
        />,
      ),
    );
  try {
    await render(firstId);
    expect(host.textContent).toContain("未开通");
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain(
      "此设备的系统、版本或现有配置不支持自动开通。",
    );

    await render(secondId);
    expect(host.textContent).not.toContain(
      "此设备的系统、版本或现有配置不支持自动开通。",
    );
    const setup = host.querySelector<HTMLButtonElement>("button")!;
    expect(setup.textContent).toBe("开通 VNC");
    expect(setup.disabled).toBe(false);
    await act(async () => setup.click());
    expect(host.textContent).toContain("正在配置…");

    await render(firstId);
    expect(host.textContent).not.toContain("正在配置…");
    expect(host.querySelector<HTMLButtonElement>("button")?.disabled).toBe(
      false,
    );
    await act(async () => {
      finishSecond!({ protocol: "vnc", state: "unavailable" });
    });
    expect(host.textContent).not.toContain("远程桌面未能开通");
    expect(enable).toHaveBeenCalledTimes(2);
    expect(enable).toHaveBeenNthCalledWith(1, firstId);
    expect(enable).toHaveBeenNthCalledWith(2, secondId);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

it("clears stale desktop setup feedback when a newer configuration observation arrives", async () => {
  vi.useFakeTimers();
  const { remote } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  const id = "00000000-0000-4000-8000-000000000001";
  const load = vi
    .spyOn(remote, "desktopConfiguration")
    .mockResolvedValueOnce({ protocol: null, setupProtocol: "vnc" })
    .mockResolvedValue({ protocol: "vnc", setupProtocol: "vnc" });
  vi.spyOn(remote, "enableDesktop").mockResolvedValue({
    protocol: "vnc",
    state: "unavailable",
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <DeviceRemoteDesktop
          client={remote}
          machineId={id}
          os="linux"
          navigate={vi.fn()}
          disabled={false}
        />,
      ),
    );
    expect(host.textContent).toContain("未开通");
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("远程桌面未能开通");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("已开通");
    expect(host.textContent).not.toContain("远程桌面未能开通");
    expect(host.querySelector("a")?.textContent).toBe("打开 VNC");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("reconnects a failed session from its original target after refresh removes that target", async () => {
  const device: RemoteTarget = {
    id: "a1d486bf-4432-490b-94d8-e38b4fd1658c",
    kind: "device",
    name: "Ubuntu",
    protocols: ["ssh"],
  };
  const { remote } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  const targets = vi.spyOn(remote, "targets").mockResolvedValue([device]);
  vi.spyOn(remote, "desktopConfiguration").mockResolvedValue({
    protocol: null,
    setupProtocol: "vnc",
  });
  const close = vi.spyOn(remote, "close").mockResolvedValue(undefined);
  let seq = 0;
  const open = vi.spyOn(remote, "open").mockImplementation(async () => ({
    id: String(++seq),
  }));
  type Connect = Parameters<typeof connectRemote>[1];
  const channels = new Map<string, Connect>();
  vi.mocked(connectRemote).mockImplementation(async (_protocol, options) => {
    channels.set(options.session.id, options);
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <RemoteWorkspace
          client={remote}
          visible
          initialTarget={"device:" + device.id}
          initialProtocol={null}
          autoConnect="reuse"
          onNewShortcutConsumed={vi.fn()}
        />,
      ),
    );
    expect(open).toHaveBeenCalledExactlyOnceWith({
      kind: "device",
      id: device.id,
      protocol: "ssh",
    });
    await act(async () => channels.get("1")!.connected());

    targets.mockResolvedValue([]);
    const newConnection = [
      ...host.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "新建连接")!;
    await act(async () => newConnection.click());
    const refreshButton = [
      ...host.querySelectorAll<HTMLButtonElement>("button"),
    ].find(
      (button) =>
        button.textContent?.trim() === "刷新" && !button.closest("[hidden]"),
    )!;
    await act(async () => refreshButton.click());
    expect(host.querySelector("select")?.textContent).toContain(
      "暂无可连接目标",
    );

    await act(async () => channels.get("1")!.closed(true));
    expect(close).toHaveBeenCalledExactlyOnceWith("1");
    const tab = host.querySelector<HTMLButtonElement>(
      ".hitchlet-remote-tab > button:first-child",
    )!;
    await act(async () => tab.click());
    const retry = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) =>
        button.textContent?.trim() === "重试" && !button.closest("[hidden]"),
    )!;
    await act(async () => retry.click());
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith({
      kind: "device",
      id: device.id,
      protocol: "ssh",
    });
    expect(channels.has("2")).toBe(true);
    await act(async () => channels.get("2")!.connected());
    expect(
      host.querySelector('.hitchlet-remote-session[data-status="connected"]'),
    ).not.toBeNull();
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(".hitchlet-remote-tab-close")
        ?.click(),
    );
    expect(close.mock.calls.map(([id]) => id)).toEqual(["1", "2"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

it("aborts old sessions and waits for the new client's targets when the remote client changes", async () => {
  const device: RemoteTarget = {
    id: "a1d486bf-4432-490b-94d8-e38b4fd1658c",
    kind: "device",
    name: "Ubuntu",
    protocols: ["ssh"],
  };
  const { remote: firstClient } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  const { remote: secondClient } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  vi.spyOn(firstClient, "targets").mockResolvedValue([device]);
  const close = vi.spyOn(firstClient, "close").mockResolvedValue(undefined);
  let seq = 0;
  const open = vi
    .spyOn(firstClient, "open")
    .mockImplementation(async () => ({ id: String(++seq) }));
  let finishTargets: ((items: RemoteTarget[]) => void) | undefined;
  const secondTargets = vi.spyOn(secondClient, "targets").mockImplementation(
    () =>
      new Promise((resolve) => {
        finishTargets = resolve;
      }),
  );
  const secondOpen = vi.spyOn(secondClient, "open");
  type Connect = Parameters<typeof connectRemote>[1];
  const channels = new Map<string, Connect>();
  vi.mocked(connectRemote).mockImplementation(async (_protocol, options) => {
    channels.set(options.session.id, options);
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (client: typeof firstClient) =>
    act(async () =>
      root.render(
        <RemoteWorkspace
          client={client}
          visible
          initialTarget={"device:" + device.id}
          initialProtocol={null}
          autoConnect="reuse"
          onNewShortcutConsumed={vi.fn()}
        />,
      ),
    );
  try {
    await render(firstClient);
    expect(open).toHaveBeenCalledExactlyOnceWith({
      kind: "device",
      id: device.id,
      protocol: "ssh",
    });
    await act(async () => channels.get("1")!.connected());
    expect(host.querySelector(".hitchlet-remote-tab")).not.toBeNull();

    await render(secondClient);
    expect(host.querySelector(".hitchlet-remote-tab")).toBeNull();
    expect(close).toHaveBeenCalledExactlyOnceWith("1");
    expect(secondOpen).not.toHaveBeenCalled();
    await act(async () => finishTargets!([]));
    expect(secondTargets).toHaveBeenCalledTimes(1);
    expect(secondOpen).not.toHaveBeenCalled();
    expect(host.querySelector("select")?.textContent).toContain(
      "暂无可连接目标",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

it("clears a lease unload error when the selected ticket changes", async () => {
  const { remote } = new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => "" },
  });
  const firstTicket = "a1d486bf-4432-490b-94d8-e38b4fd1658c";
  const secondTicket = "9b2a1289-ddb9-4ec3-8e64-1c7d9d7b72dc";
  vi.spyOn(remote, "targets").mockResolvedValue([]);
  vi.spyOn(remote, "leaseServices").mockImplementation(async (ticketId) =>
    ticketId === firstTicket
      ? [
          {
            protocol: "vnc",
            state: "ready",
            issue: null,
            desktop: "xfce",
            desktops: ["basic", "xfce"],
          },
        ]
      : [
          {
            protocol: "vnc",
            state: "closed",
            issue: null,
            desktops: ["basic"],
          },
        ],
  );
  vi.spyOn(remote, "changeLeaseService").mockRejectedValue(
    new Error("closing"),
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const navigate = vi.fn();
  try {
    await act(async () =>
      root.render(
        <LeaseRemoteSessions
          client={remote}
          ticketId={firstTicket}
          navigate={navigate}
          connected
        />,
      ),
    );
    const active = host.querySelector<HTMLButtonElement>(
      '[aria-label="卸载 Xfce"]',
    )!;
    await act(async () => active.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "桌面卸载未完成，请重试。",
    );

    await act(async () =>
      root.render(
        <LeaseRemoteSessions
          client={remote}
          ticketId={secondTicket}
          navigate={navigate}
          connected
        />,
      ),
    );
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(
      [...host.querySelectorAll(".device-remote-entry-name")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["Openbox"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});
