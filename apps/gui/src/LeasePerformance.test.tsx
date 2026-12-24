// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  HitchletClient,
  type LeaseMonitoring,
  type LeaseMonitoringHistory,
} from "@hitchlet/sdk";
import { LeasePerformance } from "./LeasePerformance.js";

const reactTestGlobal = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};
reactTestGlobal.IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

it.each([
  { draft: "", available: true },
  { draft: "1", available: true },
  { draft: undefined, available: false },
])(
  "closes monitoring with saved settings ($draft, available=$available)",
  async ({ draft, available }) => {
    const initial = {
      available,
      enabled: true,
      intervalSeconds: 5,
      retentionDays: 7,
      latestAtMs: null,
      state: "running",
      cpuLimitMillis: 750,
    };
    const writes: unknown[] = [];
    const client = new HitchletClient("http://fixture.invalid", {
      auth: { kind: "bearer", token: "test" },
      fetch: async (url, init) => {
        if (String(url).includes("/samples"))
          return Response.json({ samples: [], events: [] });
        if (init?.method === "PUT") {
          writes.push(JSON.parse(String(init.body)));
          return Response.json({ ...initial, enabled: false, state: "off" });
        }
        return Response.json(initial);
      },
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(<LeasePerformance client={client} ticketId="fixture" />),
      );
      const retention = host.querySelectorAll("input")[1]!;
      expect(retention.value).toBe("7");
      if (draft !== undefined) {
        const setValue = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!;
        await act(async () => {
          setValue.call(retention, draft);
          retention.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(retention.value).toBe(draft);
      }
      const close = [...host.querySelectorAll("button")].find(
        (button) => button.textContent === "关闭监控",
      )!;
      await act(async () => close.click());
      expect(writes).toEqual([
        { enabled: false, intervalSeconds: 5, retentionDays: 7 },
      ]);
      expect(
        host.querySelector(".profile-heading [role=status]")?.textContent,
      ).toBe("已关闭");
      expect(host.querySelector("figure")).toBeNull();
      expect(host.querySelector(".profile-time-range")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);

it("can close an enabled monitor when its history endpoint fails", async () => {
  const settings = { enabled: true, intervalSeconds: 5, retentionDays: 7 };
  const initial = {
    ...settings,
    available: true,
    state: "running",
    latestAtMs: null,
    cpuLimitMillis: 750,
  };
  const writes: unknown[] = [];
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "test" },
    fetch: async (url, init) => {
      if (String(url).includes("/samples"))
        return Response.json(
          { message: "history unavailable" },
          { status: 503 },
        );
      if (init?.method === "PUT") {
        writes.push(JSON.parse(String(init.body)));
        return Response.json({ ...initial, enabled: false, state: "off" });
      }
      return Response.json(initial);
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(<LeasePerformance client={client} ticketId="fixture" />),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "暂时无法读取性能曲线",
    );
    const close = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "关闭监控",
    )!;
    await act(async () => close.click());
    expect(writes).toEqual([{ ...settings, enabled: false }]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows a failed status read and clears the warning once the Runtime state returns", async () => {
  const second = deferred<LeaseMonitoring>();
  const initial: LeaseMonitoring = {
    available: true,
    enabled: true,
    intervalSeconds: 5,
    retentionDays: 7,
    latestAtMs: null,
    state: "running",
    cpuLimitMillis: 750,
  };
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "test" },
  });
  vi.spyOn(client.leaseMonitoring, "read")
    .mockRejectedValueOnce(new Error("status unavailable"))
    .mockImplementation(() => second.promise);
  vi.spyOn(client.leaseMonitoring, "history").mockResolvedValue({
    samples: [],
    events: [],
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () =>
      root.render(<LeasePerformance client={client} ticketId="fixture" />),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "暂时无法读取监控状态",
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await act(async () => second.resolve(initial));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe("采样中");
  } finally {
    second.resolve(initial);
    await act(async () => root.unmount());
    vi.useRealTimers();
    host.remove();
  }
});

it("hides the old OOM history while loading a different time range", async () => {
  const shortHistory = deferred<Response>();
  const event = { kind: "oom", observedAtMs: Date.now() - 60_000 };
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "test" },
    fetch: async (url) => {
      const request = new URL(String(url));
      if (request.pathname.endsWith("/samples")) {
        const width =
          Number(request.searchParams.get("until")) -
          Number(request.searchParams.get("since"));
        return width === 300_000
          ? Response.json({ samples: [], events: [event] })
          : shortHistory.promise;
      }
      return Response.json({
        available: true,
        enabled: true,
        intervalSeconds: 5,
        retentionDays: 7,
        latestAtMs: null,
        state: "running",
        cpuLimitMillis: null,
      });
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(<LeasePerformance client={client} ticketId="fixture" />),
    );
    expect(host.textContent).toContain("内存达到容器上限（OOM）");
    expect(host.querySelector("select")).toBeNull();
    const hour = host.querySelector<HTMLInputElement>(
      'input[type="radio"][value="3600000"]',
    )!;
    await act(async () => hour.click());
    expect(hour.checked).toBe(true);
    expect(host.textContent).not.toContain("内存达到容器上限（OOM）");
    await act(async () =>
      shortHistory.resolve(
        Response.json({ samples: [], events: [event, event] }),
      ),
    );
    expect(host.querySelectorAll(".error-inline")).toHaveLength(2);
  } finally {
    shortHistory.resolve(Response.json({ samples: [], events: [] }));
    await act(async () => root.unmount());
    host.remove();
  }
});

it("withdraws cached monitoring data when the Ticket is no longer visible", async () => {
  let visible = true;
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "test" },
    fetch: async (url) => {
      if (!visible)
        return Response.json({ message: "not found" }, { status: 404 });
      if (String(url).endsWith("/monitoring"))
        return Response.json({
          available: true,
          enabled: true,
          intervalSeconds: 5,
          retentionDays: 7,
          latestAtMs: null,
          state: "running",
          cpuLimitMillis: null,
        });
      return Response.json({
        samples: [],
        events: [{ kind: "oom", observedAtMs: Date.now() - 500 }],
      });
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () =>
      root.render(<LeasePerformance client={client} ticketId="fixture" />),
    );
    expect(host.textContent).toContain("内存达到容器上限（OOM）");
    visible = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(host.querySelector('[aria-label="租约性能"]')).toBeNull();
    expect(host.textContent).not.toContain("内存达到容器上限（OOM）");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    host.remove();
  }
});

it("keeps a real sampling gap open in a downsampled 30-day curve", async () => {
  const now = Date.now();
  const streamId = "319227ee-7b58-4ac8-9bda-899f96578420";
  const samples = [
    { sequence: 0, time: now - 7200_000 },
    { sequence: 1, time: now - 5400_000 },
    { sequence: 1801, time: now - 3600_000 },
  ].map(({ sequence, time }) => ({
    streamId,
    sequence,
    sample: { observedAtMs: time, memoryBytes: 100 + sequence },
  }));
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "test" },
    fetch: async (url) => {
      const request = new URL(String(url));
      if (request.pathname.endsWith("/samples"))
        return Response.json({ samples: [], events: [] });
      return Response.json({
        available: true,
        enabled: true,
        intervalSeconds: 1,
        retentionDays: 30,
        latestAtMs: null,
        state: "running",
        cpuLimitMillis: null,
      });
    },
  });
  vi.spyOn(client.leaseMonitoring, "history").mockImplementation(
    async (_ticket, since, until) => ({
      samples: until - since > 86_400_000 ? samples : [],
      events: [],
    }),
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const segments: number[] = [];
  const canvas = {
    scale: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    fillRect: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    lineWidth: 0,
    strokeStyle: "",
    lineTo(x: number, y: number) {
      if (this.lineWidth === 1.8 && this.strokeStyle === "#3b82f6" && y > 0)
        segments.push(x);
    },
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(
      () => ({ ...canvas }) as unknown as CanvasRenderingContext2D,
    );
  try {
    await act(async () =>
      root.render(<LeasePerformance client={client} ticketId="fixture" />),
    );
    await act(async () =>
      host
        .querySelector<HTMLInputElement>(
          'input[type="radio"][value="2592000000"]',
        )!
        .click(),
    );
    expect(segments).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    context.mockRestore();
    vi.unstubAllGlobals();
    host.remove();
  }
});

it.each(["overview", "details"] as const)(
  "uses the same Profile switch and range tabs in the resource inspector's %s",
  async (display) => {
    const client = new HitchletClient("http://fixture.invalid");
    let state: LeaseMonitoring = {
      available: true,
      enabled: false,
      intervalSeconds: 5,
      retentionDays: 7,
      latestAtMs: null,
      state: "off",
      cpuLimitMillis: 250,
    };
    vi.spyOn(client.leaseMonitoring, "read").mockImplementation(
      async () => state,
    );
    vi.spyOn(client.leaseMonitoring, "history").mockResolvedValue({
      samples: [],
      events: [],
    });
    const configure = vi
      .spyOn(client.leaseMonitoring, "configure")
      .mockImplementation(async (_, settings) => {
        state = {
          ...state,
          enabled: settings.enabled,
          state: settings.enabled ? "running" : "off",
        };
        return state;
      });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <LeasePerformance
            client={client}
            ticketId="fixture"
            display={display}
            inResourceInspector
          />,
        ),
      );
      const button = host.querySelector<HTMLButtonElement>(
        '.profile-heading [role="switch"]',
      )!;
      expect(button.getAttribute("aria-checked")).toBe("false");
      expect(host.querySelector(".profile-time-range")).toBeNull();
      await act(async () => button.click());
      expect(configure).toHaveBeenLastCalledWith("fixture", {
        enabled: true,
        intervalSeconds: 5,
        retentionDays: 7,
      });
      expect(button.getAttribute("aria-checked")).toBe("true");
      expect(
        host.querySelector(".profile-time-range input[type=radio]"),
      ).not.toBeNull();
      await act(async () => button.click());
      expect(button.getAttribute("aria-checked")).toBe("false");
      expect(host.querySelector("figure")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);

it("clears cached monitoring state and defers history until the new Ticket status is known", async () => {
  const nextStatus = deferred<LeaseMonitoring>();
  const statusA: LeaseMonitoring = {
    available: true,
    enabled: true,
    intervalSeconds: 5,
    retentionDays: 7,
    latestAtMs: null,
    state: "running",
    cpuLimitMillis: 750,
  };
  const statusB: LeaseMonitoring = {
    available: true,
    enabled: false,
    intervalSeconds: 5,
    retentionDays: 7,
    latestAtMs: null,
    state: "off",
    cpuLimitMillis: 750,
  };
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "test" },
  });
  vi.spyOn(client.leaseMonitoring, "read").mockImplementation(
    async (ticketId) => (ticketId === "first" ? statusA : nextStatus.promise),
  );
  const history = vi
    .spyOn(client.leaseMonitoring, "history")
    .mockImplementation(
      async (ticketId): Promise<LeaseMonitoringHistory> => ({
        samples: [],
        events:
          ticketId === "first"
            ? [{ kind: "oom", observedAtMs: Date.now() - 60_000 }]
            : [],
      }),
    );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <LeasePerformance
          client={client}
          ticketId="first"
          display="details"
          inResourceInspector
        />,
      ),
    );
    expect(host.textContent).toContain("内存达到容器上限（OOM）");
    expect(host.querySelector("figure")).not.toBeNull();
    expect(host.querySelector('[aria-label="租约性能"]')).not.toBeNull();
    await act(async () =>
      root.render(
        <LeasePerformance
          client={client}
          ticketId="second"
          display="details"
          inResourceInspector
        />,
      ),
    );
    expect(host.querySelector('[aria-label="租约性能"]')).toBeNull();
    expect(host.textContent).not.toContain("内存达到容器上限（OOM）");
    expect(history.mock.calls.filter(([id]) => id === "second")).toHaveLength(
      0,
    );
    await act(async () => nextStatus.resolve(statusB));
    expect(host.querySelector('[aria-label="租约性能"]')).not.toBeNull();
    expect(
      host.querySelector(".profile-heading [role=status]")?.textContent,
    ).toBe("已关闭");
    expect(
      host
        .querySelector('.profile-heading [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");
    expect(host.querySelector("figure")).toBeNull();
    expect(host.textContent).not.toContain("内存达到容器上限（OOM）");
    expect(history.mock.calls.filter(([id]) => id === "second")).toHaveLength(
      0,
    );
  } finally {
    nextStatus.resolve(statusB);
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps the new Ticket status when a save from the previous Ticket finishes later", async () => {
  const statusA: LeaseMonitoring = {
    available: true,
    enabled: true,
    intervalSeconds: 5,
    retentionDays: 7,
    latestAtMs: null,
    state: "running",
    cpuLimitMillis: 750,
  };
  const statusB: LeaseMonitoring = {
    ...statusA,
    latestAtMs: 1_700_000_000_000,
  };
  const closing = deferred<LeaseMonitoring>();
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "test" },
  });
  vi.spyOn(client.leaseMonitoring, "read").mockImplementation(
    async (ticketId) => (ticketId === "first" ? statusA : statusB),
  );
  vi.spyOn(client.leaseMonitoring, "history").mockResolvedValue({
    samples: [],
    events: [],
  });
  const configure = vi
    .spyOn(client.leaseMonitoring, "configure")
    .mockImplementation(() => closing.promise);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(<LeasePerformance client={client} ticketId="first" />),
    );
    const close = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "关闭监控",
    )!;
    await act(async () => close.click());
    expect(configure).toHaveBeenCalledOnce();
    await act(async () =>
      root.render(<LeasePerformance client={client} ticketId="second" />),
    );
    expect(
      host.querySelector(".profile-heading [role=status]")?.textContent,
    ).toBe("采样中");
    await act(async () =>
      closing.resolve({ ...statusA, enabled: false, state: "off" }),
    );
    expect(
      host.querySelector(".profile-heading [role=status]")?.textContent,
    ).toBe("采样中");
    expect(
      [...host.querySelectorAll("button")].some(
        (button) => button.textContent === "关闭监控",
      ),
    ).toBe(true);
    expect(host.textContent).not.toContain("无法保存监控设置");
  } finally {
    closing.resolve(statusA);
    await act(async () => root.unmount());
    host.remove();
  }
});

it("drops cached monitoring data when the authenticated client changes", async () => {
  const secondStatus = deferred<LeaseMonitoring>();
  const status: LeaseMonitoring = {
    available: true,
    enabled: true,
    intervalSeconds: 5,
    retentionDays: 7,
    latestAtMs: null,
    state: "running",
    cpuLimitMillis: 750,
  };
  const first = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "first" },
  });
  vi.spyOn(first.leaseMonitoring, "read").mockResolvedValue(status);
  vi.spyOn(first.leaseMonitoring, "history").mockResolvedValue({
    samples: [],
    events: [{ kind: "oom", observedAtMs: Date.now() - 60_000 }],
  });
  const second = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "second" },
  });
  vi.spyOn(second.leaseMonitoring, "read").mockImplementation(
    () => secondStatus.promise,
  );
  const secondHistory = vi
    .spyOn(second.leaseMonitoring, "history")
    .mockResolvedValue({ samples: [], events: [] });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <LeasePerformance
          client={first}
          ticketId="fixture"
          inResourceInspector
        />,
      ),
    );
    expect(host.textContent).toContain("内存达到容器上限（OOM）");
    await act(async () =>
      root.render(
        <LeasePerformance
          client={second}
          ticketId="fixture"
          inResourceInspector
        />,
      ),
    );
    expect(host.querySelector('[aria-label="租约性能"]')).toBeNull();
    expect(host.textContent).not.toContain("内存达到容器上限（OOM）");
    expect(secondHistory).not.toHaveBeenCalled();
    await act(async () =>
      secondStatus.resolve({ ...status, enabled: false, state: "off" }),
    );
    expect(host.querySelector('[aria-label="租约性能"]')).not.toBeNull();
    expect(
      host.querySelector(".profile-heading [role=status]")?.textContent,
    ).toBe("已关闭");
    expect(secondHistory).not.toHaveBeenCalled();
  } finally {
    secondStatus.resolve({ ...status, enabled: false, state: "off" });
    await act(async () => root.unmount());
    host.remove();
  }
});
