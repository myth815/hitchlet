// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { HitchletClient } from "@hitchlet/sdk";
import { HostEnrollmentPanel } from "./HostEnrollmentPanel.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("uses the selected Controller address for both download and connection on all platforms", async () => {
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "fixture" },
    fetch: async () =>
      Response.json({ deviceOrigin: "http://127.0.0.1:14301" }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(<HostEnrollmentPanel client={client} disabled={false} />),
    );
    const input = host.querySelector<HTMLInputElement>('input[type="url"]');
    if (!input) throw new Error("Missing Controller address");
    const commands = () =>
      Array.from(host.querySelectorAll("textarea"), (entry) => entry.value);
    expect(input.value).toBe("http://127.0.0.1:14301");
    expect(host.textContent).toContain("当前地址仅适用于 Controller 所在机器");
    expect(commands()).toHaveLength(3);
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    const enter = (value: string) =>
      act(async () => {
        set?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });

    await enter("http://hitchlet.lan:14301/join");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(commands()).toEqual(["", "", ""]);
    await enter("http://hitchlet.lan:14301/");
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(host.textContent).not.toContain("当前地址仅适用于");
    for (const [index, platform] of ["linux", "macos", "windows"].entries()) {
      expect(commands()[index]).toContain(
        "http://hitchlet.lan:14301/join/device/" + platform + "/",
      );
      expect(commands()[index]).toContain(
        "install --controller 'http://hitchlet.lan:14301'",
      );
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
