// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  ComputeClientError,
  type HitchletClient,
  type StorageOperationView,
} from "@hitchlet/sdk";
import { StorageOperationRetry } from "./StorageActions.js";
import { StorageFiles } from "./StorageFiles.js";
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const id = "00000000-0000-4000-8000-000000000001";
it("does not offer an unsupported retry for a failed operation", async () => {
  const container = document.createElement("div"),
    root = createRoot(container),
    retry = vi.fn();
  const operation: StorageOperationView = {
    id,
    updatedAt: new Date().toISOString(),
    kind: "archive",
    state: "failed",
    reason: "archive_failed",
  };
  const client = {
    operations: { retry },
  } as unknown as HitchletClient["storage"];
  try {
    await act(async () =>
      root.render(
        <StorageOperationRetry
          client={client}
          consumerId={id}
          canWrite
          onUnauthorized={() => {}}
          onChanged={() => {}}
          operation={operation}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain("当前不可重试");
    expect(retry).not.toHaveBeenCalled();
    await act(async () =>
      root.render(
        <StorageOperationRetry
          client={client}
          consumerId={id}
          canWrite
          onUnauthorized={() => {}}
          onChanged={() => {}}
          operation={{ ...operation, state: "partial" }}
        />,
      ),
    );
    expect(container.querySelector("button")?.textContent).toContain(
      "重试此操作",
    );
  } finally {
    await act(async () => root.unmount());
  }
});
it("explains a 422 as unsupported, not missing authorization", async () => {
  const container = document.createElement("div"),
    root = createRoot(container),
    unauthorized = vi.fn();
  const client = {
    export: async () => {
      throw new ComputeClientError({
        statusCode: 422,
        code: "storage_content_unsupported",
        message: "unsupported",
      });
    },
  } as unknown as HitchletClient["storage"];
  try {
    await act(async () =>
      root.render(
        <StorageFiles
          client={client}
          resource={{ kind: "version", versionId: id }}
          onUnauthorized={unauthorized}
        />,
      ),
    );
    await act(async () => container.querySelector("button")!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "不支持",
    );
    expect(unauthorized).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});
