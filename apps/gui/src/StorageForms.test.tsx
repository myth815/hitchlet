// @vitest-environment jsdom
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { it } from "vitest";
import type { AcquireRequest, HitchletClient } from "@hitchlet/sdk";
import { ConsumerEnvironmentAcquire } from "./ConsumerEnvironmentAcquire.js";
import {
  TicketReturnStorage,
  type TicketReturnIntent,
} from "./TicketStorage.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const id = (number: number) =>
  `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const systemVersionId = id(1);
const workspaces = [
  { slotId: id(2), versionId: id(3), name: "代码" },
  { slotId: id(4), versionId: id(5), name: "结果" },
];
const diskSet = { systemVersionId, workspaces };
const at = "2026-12-31T00:00:00.000Z";
const saved = [id(6), id(7)].map((checkoutId) => ({
  ...diskSet,
  checkoutId,
  stopPointId: id(8),
  savedAt: at,
}));
const versionFields = { createdAt: at, logicalBytes: 0, parentVersionIds: [] };
const systems = [systemVersionId, id(9)].map((versionId) => ({
  ...versionFields,
  versionId,
  kind: "system",
  imageVersionId: id(10),
}));
const versions = workspaces.map((slot) => ({
  ...versionFields,
  ...slot,
  kind: "workspace",
}));

function page<T>(items: readonly T[], cursor?: string) {
  return cursor
    ? { items: items.slice(1), nextCursor: null }
    : { items: items.slice(0, 1), nextCursor: "next" };
}

const client = {
  catalog: async () => ({ versions: [], networks: [], storage: [], nodes: [] }),
  storage: {
    checkouts: {
      list: async (query?: { cursor?: string }) => page(saved, query?.cursor),
      get: async (checkoutId: string) =>
        saved.find((entry) => entry.checkoutId === checkoutId),
    },
    versions: {
      list: async (query: { kind: "system" | "workspace"; cursor?: string }) =>
        query.kind === "system"
          ? page(systems, query.cursor)
          : page(versions, query.cursor),
    },
  },
} as unknown as HitchletClient;

async function withView(
  view: React.ReactNode,
  test: (element: HTMLElement) => Promise<void>,
) {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => root.render(view));
    await test(element);
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
}

function labeled(element: HTMLElement, label: string) {
  const found = [...element.querySelectorAll("label")].find((candidate) =>
    candidate.textContent.trim().startsWith(label),
  );
  assert.ok(found, label);
  return found;
}

async function choose(element: HTMLElement, label: string, value: string) {
  const control = labeled(element, label).querySelector("select");
  assert.ok(control);
  assert.ok(
    [...control.options].some((option) => option.value === value),
    value,
  );
  await act(async () => {
    control.value = value;
    control.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
}

async function click(element: HTMLElement, label: string) {
  const control = [...element.querySelectorAll("button")].find(
    (candidate) => candidate.textContent.trim() === label,
  );
  assert.ok(control, label);
  await act(async () => control.click());
}

function acquire(onAcquire: (value: AcquireRequest) => void) {
  return (
    <ConsumerEnvironmentAcquire
      client={client}
      hasTicketWrite
      canOperate
      busy={false}
      blocked={false}
      onAcquire={onAcquire}
    />
  );
}

it("submits a saveable zero-workspace environment with the selected default policy", async () => {
  const requests: AcquireRequest[] = [];
  await withView(
    acquire((value) => requests.push(value)),
    async (element) => {
      await click(element, "提交申请");
      await choose(element, "开始方式", "new");
      await choose(element, "归还时的默认策略", "system");
      await click(element, "提交申请");
      await choose(element, "开始方式", "temporary");
      await click(element, "提交申请");
    },
  );
  const ordinary = { environment: { mode: "requirements", os: "linux" } };
  assert.deepEqual(requests, [
    ordinary,
    {
      ...ordinary,
      checkout: { mode: "new", workspaces: [] },
      retention: { mode: "versions", system: true, workspaceSlotIds: [] },
    },
    ordinary,
  ]);
});

it("keeps selected disks while loading more versions and can reopen a second-page checkout", async () => {
  const requests: AcquireRequest[] = [];
  await withView(
    acquire((value) => requests.push(value)),
    async (element) => {
      await choose(element, "开始方式", "compose");
      await choose(element, "系统版本", systemVersionId);
      await choose(element, "添加工作盘版本", id(3));
      await click(element, "更多系统版本");
      await click(element, "更多工作盘版本");
      await choose(element, "添加工作盘版本", id(5));
      await click(element, "提交申请");
      await choose(element, "开始方式", "checkout");
      await click(element, "更多保存点");
      await choose(element, "已保存环境", id(7));
      await click(element, "提交申请");
    },
  );
  assert.deepEqual(requests, [
    {
      checkout: {
        mode: "compose",
        systemVersionId,
        workspaces: workspaces.map(({ slotId, versionId }) => ({
          slotId,
          versionId,
        })),
      },
    },
    {
      checkout: { mode: "checkout", checkoutId: id(7) },
      restoreExecution: "off",
    },
  ]);
});

it("returns the system and selected workspace without requesting unsupported execution retention", async () => {
  const intents: TicketReturnIntent[] = [];
  await withView(
    <TicketReturnStorage
      disks={diskSet}
      disabled={false}
      onEnd={(intent) => intents.push(intent)}
    />,
    async (element) => {
      assert.doesNotMatch(element.textContent, /额外保留运行现场/);
      await act(async () => element.querySelector("summary")?.click());
      await click(element, "确认归还");
      await choose(element, "本次保留范围", "workspaces");
      const system = labeled(element, "同时保留系统和用户目录").querySelector(
        "input",
      );
      const workspace = labeled(element, "结果").querySelector("input");
      assert.ok(system && workspace);
      await act(async () => system.click());
      await act(async () => workspace.click());
      await click(element, "确认归还");
    },
  );
  assert.deepEqual(intents, [
    {},
    {
      retention: { mode: "versions", system: true, workspaceSlotIds: [id(4)] },
    },
  ]);
});

it("keeps hidden workspace drafts out of temporary requests and offers supported restore choices", async () => {
  const requests: AcquireRequest[] = [];
  await withView(
    acquire((value) => requests.push(value)),
    async (element) => {
      const workspaceName = () =>
        element.querySelector<HTMLInputElement>('[aria-label="工作盘 1 名称"]');
      assert.doesNotMatch(element.textContent, /添加工作盘/);
      await choose(element, "开始方式", "new");
      await click(element, "添加工作盘");
      const name = workspaceName();
      const setValue = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      assert.ok(name && setValue);
      await act(async () => {
        setValue.call(name, "草稿");
        name.dispatchEvent(new window.Event("input", { bubbles: true }));
      });

      await choose(element, "开始方式", "temporary");
      assert.equal(workspaceName(), null);
      assert.doesNotMatch(element.textContent, /添加工作盘/);
      await click(element, "提交申请");

      await choose(element, "开始方式", "new");
      assert.equal(workspaceName()?.value, "草稿");
      await click(element, "提交申请");

      await choose(element, "开始方式", "checkout");
      const restore = labeled(element, "恢复运行现场").querySelector("select");
      assert.ok(restore);
      assert.deepEqual(
        [...restore.options].map(({ value }) => value),
        ["off", "prefer"],
      );
    },
  );
  assert.deepEqual(
    requests.map(({ checkout }) => checkout),
    [undefined, { mode: "new", workspaces: [{ name: "草稿" }] }],
  );
});
