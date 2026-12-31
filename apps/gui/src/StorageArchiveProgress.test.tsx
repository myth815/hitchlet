// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { HitchletClient } from "@hitchlet/sdk";
import { StorageFiles } from "./StorageFiles.js";
import { StorageResourceActions } from "./StorageActions.js";
import { StorageWorkspace } from "./StorageWorkspace.js";
import { workspaceRoute } from "./workspace-route.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const resource = {
  kind: "version" as const,
  versionId: "b87119f5-10fc-43eb-99aa-da4d3e1a8219",
};
const operationId = "8f75b934-6afe-4f33-81e3-c34e21a77a81";
const consumerId = "4a8f0445-75c7-499b-ab24-cc4805a974c7";
const page = { items: [], nextCursor: null };
const date = "2026-12-31T10:00:00.000Z";
let root: ReturnType<typeof createRoot> | undefined;
let mount: HTMLElement | undefined;
afterEach(async () => {
  await act(() => root?.unmount());
  root = undefined;
  mount?.remove();
  mount = undefined;
});
const render = async (element: React.ReactNode) => {
  const el = document.createElement("div");
  mount = el;
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(element));
  return el;
};
const click = async (el: HTMLElement, label: string) => {
  const button = [...el.querySelectorAll("button")].find(
    (b) => b.textContent === label,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
};
it("keeps the loaded directory and original cursor after a failed next page", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({
      kind: "directory",
      items: [{ kind: "directory", name: "first" }],
      nextCursor: "exact-cursor",
    })
    .mockRejectedValueOnce(Error("temporary"))
    .mockResolvedValueOnce({
      kind: "directory",
      items: [{ kind: "directory", name: "second" }],
      nextCursor: null,
    });
  const client = { read } as unknown as HitchletClient["storage"];
  const el = await render(
    <StorageFiles
      client={client}
      resource={resource}
      onUnauthorized={vi.fn()}
    />,
  );
  await click(el, "读取目录");
  await click(el, "下一页");
  expect(el.textContent).toContain("first");
  expect(el.textContent).toContain("重试此页");
  await click(el, "重试此页");
  expect(read.mock.calls[1]![0]).toEqual(read.mock.calls[2]![0]);
  expect(read.mock.calls[2]![0].cursor).toBe("exact-cursor");
  expect(el.textContent).toContain("first");
  expect(el.textContent).toContain("second");
  expect(el.textContent).not.toContain("重试此页");
});
it("opens the authoritative existing automatic operation instead of issuing archive again", async () => {
  const archive = vi.fn(),
    navigate = vi.fn();
  const client = {
    archive,
    references: { list: async () => page },
  } as unknown as HitchletClient["storage"];
  const el = await render(
    <StorageResourceActions
      client={client}
      resource={resource}
      consumerId={consumerId}
      canRead
      canWrite
      onChanged={vi.fn()}
      onUnauthorized={vi.fn()}
      navigate={navigate}
      archive={{
        available: false,
        operation: { id: operationId, state: "pending" },
      }}
    />,
  );
  expect(el.textContent).toContain("未配置可用的归档服务");
  await click(el, "查看原归档进度");
  expect(navigate.mock.calls[0]![0]).toContain(operationId);
  expect(archive).not.toHaveBeenCalled();
});
it("completed archive has a link back to its logical resource and an actual export action", async () => {
  const client = {
    checkouts: { list: async () => page },
    versions: { list: async () => page },
    usage: async () => ({
      retainedBytes: 0,
      reservedBytes: 0,
      limitBytes: null,
    }),
    operations: {
      get: async () => ({
        kind: "archive",
        state: "completed",
        id: operationId,
        updatedAt: date,
        resource,
        archiveAvailable: false,
      }),
    },
  } as unknown as HitchletClient["storage"];
  const route = workspaceRoute({
    pathname: "/storage",
    search: "?operationId=" + operationId,
  });
  const el = await render(
    <StorageWorkspace
      client={client}
      consumerId={consumerId}
      canApply={false}
      route={route}
      navigate={vi.fn()}
      acquireHref="/tickets"
      revision={0}
      onUnauthorized={vi.fn()}
    />,
  );
  const back = [...el.querySelectorAll("a")].find(
    (a) => a.textContent === "返回存储资源",
  );
  expect(back?.getAttribute("href")).toContain(resource.versionId);
  expect(el.textContent).toContain("导出存档");
  expect(el.textContent).not.toContain("读取文件");
});
