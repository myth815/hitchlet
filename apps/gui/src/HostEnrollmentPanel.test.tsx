// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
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
    expect(commands()).toEqual([]);
    expect(host.querySelector(".host-enrollment-commands")).toBeNull();
    await enter("http://hitchlet.lan:14301/");
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(host.textContent).not.toContain("当前地址仅适用于");
    for (const [index, platform] of ["linux", "macos", "windows"].entries()) {
      const command = commands()[index];
      expect(command).toContain("u='http://hitchlet.lan:14301'");
      expect(command).toContain("$u/join/device/" + platform + "/");
      expect(command).toContain(
        "install --controller " + (platform === "windows" ? "$u" : '"$u"'),
      );
      expect(command).not.toContain("\n");
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shares the machine name and requires SSH host confirmation before WSS enrollment", async () => {
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "fixture" },
    fetch: async () =>
      Response.json({ deviceOrigin: "https://hitchlet.example" }),
  });
  const inventory = client.admin.inventory;
  const fingerprint = "SHA256:" + "a".repeat(43);
  const identity = "6a31cddc-ada4-4020-951b-a3e671261d09";
  const origin = "https://node.example:9443";
  const enroll = vi
    .spyOn(inventory, "enrollOverSsh")
    .mockResolvedValueOnce({ status: "verify", fingerprint })
    .mockResolvedValueOnce({ status: "installed", origin, identity });
  vi.spyOn(inventory, "deviceConnections").mockResolvedValue([
    { direction: "controller", identity, origin, status: "online" },
  ]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(<HostEnrollmentPanel client={client} disabled={false} />),
    );
    const [passive, active] =
      host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(passive?.title).toContain("节点 IP 可以变化");
    expect(active?.title).toContain("DDNS");
    const name = host.querySelector<HTMLInputElement>(
      ".host-enrollment-name input",
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(name, "Test node");
      name.dispatchEvent(new Event("input", { bubbles: true }));
      active!.click();
    });
    expect(host.querySelector(".host-enrollment-commands")).toBeNull();
    const form = host.querySelector("form")!;
    const field = (name: string) =>
      form.querySelector<HTMLInputElement>('[name="' + name + '"]')!;
    field("host").value = "node.example";
    field("username").value = "admin";
    field("password").value = "fixture-password";
    const submit = () => act(async () => form.querySelector("button")!.click());
    await submit();
    expect(enroll.mock.calls[0]?.[0]).toMatchObject({
      name: "Test node",
      port: 22,
      servicePort: 9443,
    });
    expect(enroll.mock.calls[0]?.[0]).not.toHaveProperty("fingerprint");
    expect(host.textContent).toContain(fingerprint);
    await submit();
    expect(enroll.mock.calls[1]?.[0]).toMatchObject({ fingerprint });
    expect(field("password").value).toBe("");
    expect(host.textContent).toContain("设备在线");
    await act(async () => passive!.click());
    expect(host.querySelector("textarea")?.value).toContain(
      "--name 'Test node'",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
