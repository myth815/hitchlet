// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { HitchletClient, type SystemProfileStatus } from "@hitchlet/sdk";
import { expect, it, vi } from "vitest";
import { SystemPerformance } from "./SystemPerformance.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const machineId = "a1d486bf-4432-490b-94d8-e38b4fd1658c";
const initial: SystemProfileStatus = {
  available: true,
  enabled: true,
  intervalSeconds: 8,
  release: null,
  latestAtMs: 1700000000000,
  processId: null,
  failure: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function fixture() {
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "test" },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const timeRange = { value: 300_000, onChange: vi.fn() };
  const onUnauthorized = vi.fn();
  return {
    client,
    host,
    timeRange,
    switch: () => host.querySelector<HTMLButtonElement>('[role="switch"]')!,
    render: (
      canWrite = true,
      target: { scope?: "host" | "engine"; id?: string } = {},
    ) =>
      act(async () =>
        root.render(
          <SystemPerformance
            client={client}
            scope={target.scope ?? "host"}
            id={target.id ?? machineId}
            architecture="amd64"
            canWrite={canWrite}
            overview
            timeRange={timeRange}
            onUnauthorized={onUnauthorized}
          />,
        ),
      ),
    close: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it("switches host sampling in one click and keeps a late poll from undoing the confirmed state", async () => {
  vi.useFakeTimers();
  const view = fixture();
  const on: SystemProfileStatus = { ...initial, agentManaged: true };
  const off = { ...on, enabled: false };
  const stale = deferred<SystemProfileStatus>();
  const closing = deferred<SystemProfileStatus>();
  vi.spyOn(view.client.systemProfiles, "status")
    .mockResolvedValue(on)
    .mockResolvedValueOnce(on)
    .mockImplementationOnce(() => stale.promise);
  const history = vi
    .spyOn(view.client.systemProfiles, "history")
    .mockResolvedValue({ samples: [], events: [] });
  const write = vi
    .spyOn(view.client.systemProfiles, "configure")
    .mockImplementationOnce(() => closing.promise)
    .mockResolvedValueOnce(on);
  const chart = () => view.host.querySelector("figure");
  const range = () => view.host.querySelector('[role="radiogroup"]');

  try {
    await view.render();
    expect(view.switch().getAttribute("aria-checked")).toBe("true");
    expect(
      view.switch().closest(".profile-heading")?.querySelector("h3")
        ?.textContent,
    ).toBe("Profile 总览");
    const rangeLabel = range()?.querySelector(".profile-time-range-label");
    expect(range()?.getAttribute("aria-labelledby")).toBe(rangeLabel?.id);
    expect(rangeLabel?.textContent).toBe("时间范围");
    expect(
      rangeLabel?.nextElementSibling?.querySelectorAll('input[type="radio"]'),
    ).toHaveLength(4);
    await act(async () =>
      range()
        ?.querySelector<HTMLInputElement>('input[value="3600000"]')
        ?.click(),
    );
    expect(view.timeRange.onChange).toHaveBeenCalledExactlyOnceWith(3_600_000);
    expect(chart()).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await act(async () => view.switch().click());
    expect(view.switch().disabled).toBe(true);
    expect(view.switch().getAttribute("aria-checked")).toBe("true");
    expect(write).toHaveBeenNthCalledWith(1, "host", machineId, {
      enabled: false,
    });
    await act(async () => closing.resolve(off));
    expect(view.switch().getAttribute("aria-checked")).toBe("false");
    expect(
      view.host.querySelector(".profile-heading [role=status]")?.textContent,
    ).toBe("已关闭");
    expect(range()).toBeNull();
    expect(chart()).toBeNull();

    history.mockClear();
    await act(async () => stale.resolve(on));
    expect(view.switch().getAttribute("aria-checked")).toBe("false");
    expect(history).not.toHaveBeenCalled();
    await act(async () => view.switch().click());
    expect(write).toHaveBeenNthCalledWith(2, "host", machineId, {
      enabled: true,
      intervalSeconds: 8,
    });
    expect(view.switch().getAttribute("aria-checked")).toBe("true");
    expect(chart()).not.toBeNull();
    await view.render(false);
    expect(view.host.querySelector('[role="switch"]')).toBeNull();
    expect(chart()).not.toBeNull();
  } finally {
    await view.close();
    vi.useRealTimers();
  }
});

it.each([true, false])(
  "uses a saved Profile source or shows the first-time picker (configured=%s)",
  async (configured) => {
    const view = fixture();
    const release: SystemProfileStatus["release"] = configured
      ? {
          repository: "tools/system-profile",
          origin: "https://registry.example",
          manifestDigest: "sha256:" + "a".repeat(64),
          diskDigest: "sha256:" + "b".repeat(64),
        }
      : null;
    const off = { ...initial, enabled: false, release };
    vi.spyOn(view.client.systemProfiles, "status").mockResolvedValue(off);
    const write = vi
      .spyOn(view.client.systemProfiles, "configure")
      .mockResolvedValue({ ...off, enabled: true });
    vi.spyOn(view.client.systemProfiles, "history").mockResolvedValue({
      samples: [],
      events: [],
    });
    const catalogue = vi
      .spyOn(view.client.artifactSources, "listForDisplay")
      .mockResolvedValue({ sources: [], artifacts: [] });
    try {
      await view.render();
      await act(async () => view.switch().click());
      if (release) {
        expect(write).toHaveBeenCalledExactlyOnceWith("host", machineId, {
          enabled: true,
          intervalSeconds: 8,
          source: {
            repository: release.repository,
            manifestDigest: release.manifestDigest,
          },
        });
        expect(catalogue).not.toHaveBeenCalled();
        expect(view.switch().getAttribute("aria-checked")).toBe("true");
      } else {
        expect(catalogue).toHaveBeenCalledOnce();
        expect(view.host.querySelector("select")?.textContent).toContain(
          "选择 Profile 版本",
        );
        expect(write).not.toHaveBeenCalled();
        expect(view.switch().getAttribute("aria-checked")).toBe("false");
      }
    } finally {
      await view.close();
    }
  },
);

it("closes an open source picker when the selected resource changes", async () => {
  const view = fixture();
  const off: SystemProfileStatus = {
    ...initial,
    enabled: false,
    release: null,
    latestAtMs: null,
  };
  vi.spyOn(view.client.systemProfiles, "status").mockResolvedValue(off);
  vi.spyOn(view.client.systemProfiles, "history").mockResolvedValue({
    samples: [],
    events: [],
  });
  const catalogue = vi
    .spyOn(view.client.artifactSources, "listForDisplay")
    .mockResolvedValue({ sources: [], artifacts: [] });
  try {
    await view.render();
    await act(async () => view.switch().click());
    expect(catalogue).toHaveBeenCalled();
    expect(view.host.querySelector("select")).not.toBeNull();
    await view.render(true, {
      id: "b1d486bf-4432-490b-94d8-e38b4fd1658c",
    });
    expect(view.host.querySelector("select")).toBeNull();
    expect(view.switch().getAttribute("aria-checked")).toBe("false");
    expect(view.switch().disabled).toBe(false);
  } finally {
    await view.close();
  }
});

it("ignores a previous resource's failed save after the selection changes", async () => {
  const view = fixture();
  const release: SystemProfileStatus["release"] = {
    repository: "tools/system-profile",
    origin: "https://registry.example",
    manifestDigest: "sha256:" + "a".repeat(64),
    diskDigest: "sha256:" + "b".repeat(64),
  };
  const off: SystemProfileStatus = {
    ...initial,
    enabled: false,
    release,
    latestAtMs: null,
  };
  let rejectSave!: (reason: unknown) => void;
  const failing = new Promise<SystemProfileStatus>((_, reject) => {
    rejectSave = reject;
  });
  vi.spyOn(view.client.systemProfiles, "status").mockResolvedValue(off);
  vi.spyOn(view.client.systemProfiles, "history").mockResolvedValue({
    samples: [],
    events: [],
  });
  const write = vi
    .spyOn(view.client.systemProfiles, "configure")
    .mockImplementationOnce(() => failing);
  try {
    await view.render();
    await act(async () => view.switch().click());
    expect(write).toHaveBeenCalledOnce();
    expect(view.switch().disabled).toBe(true);
    await view.render(true, {
      id: "b1d486bf-4432-490b-94d8-e38b4fd1658c",
    });
    expect(view.switch().disabled).toBe(false);
    expect(view.switch().getAttribute("aria-checked")).toBe("false");
    await act(async () => rejectSave(new Error("save failed")));
    expect(view.switch().disabled).toBe(false);
    expect(view.switch().getAttribute("aria-checked")).toBe("false");
    expect(view.host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    rejectSave(new Error("cleanup"));
    await view.close();
  }
});
