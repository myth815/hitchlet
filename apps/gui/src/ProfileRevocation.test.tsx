// @vitest-environment jsdom
import { HitchletClient, type RevocationImpact } from "@hitchlet/sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProfileRevocation } from "./ProfileRevocation.js";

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
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("ProfileRevocation preview", () => {
  it("drops a late preview result after the profile version advances", async () => {
    const profileId = id(10);
    const revisionId = id(11);
    const client = new HitchletClient("https://profiles.test", {
      fetch: async () => Response.json([]),
    });
    vi.spyOn(client.admin, "profileRevisions").mockResolvedValue([
      {
        id: revisionId,
        profileId,
        revision: 2,
        isCurrent: true,
        revokedAt: null,
      },
    ]);
    const impact: RevocationImpact = {
      affectedTicketIds: [id(12)],
      affectedValidationIds: [],
      affectedInfrastructureAllocationIds: [],
      canRevoke: true,
      disabledReasons: [],
    };
    const pending =
      deferred<
        Awaited<ReturnType<HitchletClient["admin"]["previewGrantRevocation"]>>
      >();
    const preview = vi
      .spyOn(client.admin, "previewGrantRevocation")
      .mockReturnValue(pending.promise);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push({ root, host });
    const action = async (
      _label: string,
      work: (key: string) => Promise<unknown>,
    ) => {
      await work("revoke-key");
      return true;
    };
    await act(async () => {
      root.render(
        <ProfileRevocation
          client={client}
          disabled={false}
          action={action}
          kind="network"
          profile={{ id: profileId, version: 2 }}
          onRevoked={vi.fn()}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const select = host.querySelector("select")!;
    await act(async () => {
      select.value = revisionId;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const reason = host.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(reason, "Incident review");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const previewButton = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("预览吊销影响"),
    )!;
    await act(async () => previewButton.click());
    expect(preview).toHaveBeenCalledWith({
      profileKind: "network",
      profileRevisionId: revisionId,
      reason: "Incident review",
      expectedProfileVersion: 2,
    });
    await act(async () => {
      root.render(
        <ProfileRevocation
          client={client}
          disabled={false}
          action={action}
          kind="network"
          profile={{ id: profileId, version: 3 }}
          onRevoked={vi.fn()}
        />,
      );
    });
    await act(async () => pending.resolve(impact));
    expect(host.textContent).not.toContain("确认永久吊销");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
