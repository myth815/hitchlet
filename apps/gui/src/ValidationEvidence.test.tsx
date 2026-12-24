// @vitest-environment jsdom
import React from "react";
import {
  ComputeClientError,
  HitchletClient,
  type StorageRequest,
} from "@hitchlet/sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ValidationEvidence, ValidationStorage } from "./ValidationEvidence.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const roots: Array<{ root: Root; host: HTMLDivElement }> = [];

afterEach(async () => {
  for (const { root, host } of roots.splice(0)) {
    await act(async () => root.unmount());
    host.remove();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function mount(element: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push({ root, host });
  return { root, host };
}

function button(root: ParentNode, text: string) {
  const found = [...root.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!found) throw new Error(`Missing button ${text}`);
  return found;
}

describe("ValidationStorage", () => {
  it("chooses an unused validation mount target after removing an earlier mount", async () => {
    const client = new HitchletClient("https://validation.test", {
      fetch: async () => Response.json([]),
    });
    vi.spyOn(client, "catalog").mockResolvedValue({
      observedAtMs: 1,
      quota: {
        maxQueuedTickets: 1,
        maxActiveTickets: 1,
        maxLeaseTtlSeconds: 60,
        maxLifetimeSeconds: 120,
        maxResources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        defaultExpiryPolicyId: id(1),
      },
      versions: [],
      networks: [],
      nodes: [],
      storage: [
        {
          id: id(2),
          name: "shared",
          revisionId: id(3),
          revision: 1,
          allowedSubpaths: ["team-a"],
          allowedModes: ["read_only"],
        },
      ],
    });
    function Harness() {
      const [value, update] = React.useState<StorageRequest[]>([]);
      return (
        <>
          <ValidationStorage
            client={client}
            value={value}
            onChange={update}
            disabled={false}
          />
          <output>{value.map((mount) => mount.mountPath).join(",")}</output>
        </>
      );
    }
    const { root, host } = mount(null);
    await act(async () => {
      root.render(<Harness />);
    });
    await act(async () => button(host, "读取安全存储目录").click());
    for (let index = 0; index < 2; index += 1)
      await act(async () => button(host, "添加验证挂载").click());
    expect(host.querySelector("output")?.textContent).toBe(
      "/workspace/validation1,/workspace/validation2",
    );
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.trim() === "移除验证挂载")
        ?.click(),
    );
    await act(async () => button(host, "添加验证挂载").click());
    expect(host.querySelector("output")?.textContent).toBe(
      "/workspace/validation2,/workspace/validation3",
    );
  });
});

describe("ValidationEvidence", () => {
  function view(validationId: string, state: "succeeded" | "failed") {
    return {
      id: validationId,
      imageArtifactId: id(20),
      nodeId: id(21),
      requestedByConsumerId: id(22),
      reportId: validationId,
      acceptedContract: {},
      state,
      testOutcome:
        state === "succeeded" ? ("passed" as const) : ("failed" as const),
      cleanupStatus: "complete" as const,
      scope: {},
      checks: {},
      deadlineMs: 10000,
      finishedAtMs: 1,
      evidenceExpiresAtMs: null,
      version: 1,
      createdAtMs: 1,
      updatedAtMs: 2,
    };
  }

  it("drops a late validation response after the selected id changes", async () => {
    const client = new HitchletClient("https://validation.test", {
      fetch: async () => Response.json([]),
    });
    const firstId = id(30);
    const secondId = id(31);
    const first = deferred<ReturnType<typeof view>>();
    const second = deferred<ReturnType<typeof view>>();
    const validation = vi
      .spyOn(client.admin, "validation")
      .mockImplementation((requestedId) =>
        requestedId === firstId ? first.promise : second.promise,
      );
    const { root, host } = mount(null);
    await act(async () => {
      root.render(<ValidationEvidence client={client} id={firstId} />);
    });
    await act(async () => button(host, "检查原验证报告与截止").click());
    expect(validation).toHaveBeenLastCalledWith(firstId);
    await act(async () => {
      root.render(<ValidationEvidence client={client} id={secondId} />);
    });
    await act(async () => first.resolve(view(firstId, "succeeded")));
    expect(host.textContent).not.toContain("当前状态 succeeded");
    await act(async () => button(host, "检查原验证报告与截止").click());
    expect(validation).toHaveBeenLastCalledWith(secondId);
    await act(async () => second.resolve(view(secondId, "failed")));
    expect(host.textContent).toContain("当前状态 failed");
  });

  it("clears a previous read error when a later report read succeeds", async () => {
    const client = new HitchletClient("https://validation.test", {
      fetch: async () => Response.json([]),
    });
    const validationId = id(40);
    const validation = vi
      .spyOn(client.admin, "validation")
      .mockRejectedValueOnce(
        new ComputeClientError({
          code: "NETWORK_RESULT_UNKNOWN",
          message: "offline",
        }),
      )
      .mockResolvedValueOnce(view(validationId, "succeeded"));
    const { root, host } = mount(null);
    await act(async () => {
      root.render(<ValidationEvidence client={client} id={validationId} />);
    });
    await act(async () => button(host, "检查原验证报告与截止").click());
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => button(host, "检查原验证报告与截止").click());
    expect(validation).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("当前状态 succeeded");
  });
});
