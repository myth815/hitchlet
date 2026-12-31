import { describe, expect, it } from "vitest";
import type { LivePublication } from "@hitchlet/resources/managed-network";
import type { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";
import { DeviceProjectDirectory } from "../src/bootstrap/network/device-project-directory.js";

const device = { consumerId: "me", enrollmentId: "enrolled", peerId: "peer" };
function publication(name: string, service = true): LivePublication {
  const hostname = name + ".n-project.example";
  return {
    consumerId: "me",
    publicKey: "key-" + name,
    publication: {
      hostname,
      zoneId: "zone",
      services: service ? [{ protocol: "http", port: 80, alias: "web" }] : [],
      records: [
        { id: name, type: "A", name: hostname, content: "100.88.0.1" },
        {
          id: name + "-alias",
          type: "CNAME",
          name: "web.n-project.example",
          content: hostname,
        },
      ],
    },
  };
}
function fixture() {
  let session = new AbortController();
  let capability: ReturnType<DeviceChannels["commandState"]> = "ready";
  const responses: Array<{
    respond: (ok: boolean) => void;
    signal: AbortSignal;
    request: object;
  }> = [];
  const access = new DeviceProjectDirectory({
    commandState: () => capability,
    currentSession: () => session.signal,
    call: (enrollment, send, signal, options) => {
      expect(enrollment).toBe(device.enrollmentId);
      expect(send("opaque")).toEqual({
        type: "project.directory",
        id: "opaque",
      });
      return new Promise((resolve) =>
        responses.push({
          signal,
          request: options.request,
          respond: (ok) => resolve(options.decode({ observed: ok })),
        }),
      );
    },
  });
  return {
    access,
    responses,
    replace() {
      session.abort();
      session = new AbortController();
    },
    capability(v: typeof capability) {
      capability = v;
    },
  };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("project directory on the current developer device", () => {
  it("confirms a single publication without waiting for a sibling or touching a bare member", async () => {
    const { access, responses } = fixture();
    const a = publication("a"),
      b = publication("b"),
      bare = publication("bare", false);
    access.observe("network", [device], [a, b, bare]);
    expect(responses).toHaveLength(2);
    expect(responses[0]?.request).toEqual({
      address: "100.88.0.1",
      aliases: ["web"],
      hostname: a.publication.hostname,
      publicKey: a.publicKey,
    });
    expect(access.status("network", device, a)).toBe("pending");
    responses[0]!.respond(true);
    await flush();
    expect(access.status("network", device, a)).toBe("confirmed");
    expect(access.status("network", device, b)).toBe("pending");
    expect(access.status("network", device, bare)).toBeUndefined();
    access.observe("network", [device], [a, b]);
    expect(responses).toHaveLength(2);
    expect(access.status("network", device, { ...a, publicKey: "new" })).toBe(
      "pending",
    );
    expect(access.status("network", { ...device, peerId: "new" }, a)).toBe(
      "pending",
    );
    expect(access.status("other", device, a)).toBe("pending");
    access.observe("network", [], []);
    expect(responses[1]?.signal.aborted).toBe(true);
    responses[1]!.respond(true);
    await flush();
    expect(access.status("network", device, b)).toBe("pending");
  });
  it("discards old session replies and rechecks an unconfirmed peer on normal reconciliation", async () => {
    const { access, responses, replace, capability } = fixture();
    const a = publication("a");
    const run = () => access.observe("network", [device], [a]);
    run();
    replace();
    run();
    responses[0]!.respond(true);
    responses[1]!.respond(false);
    await flush();
    expect(access.status("network", device, a)).toBe("pending");
    run();
    responses[2]!.respond(true);
    await flush();
    expect(access.status("network", device, a)).toBe("confirmed");
    for (const state of ["offline", "driver_unavailable"] as const) {
      capability(state);
      run();
      expect(access.status("network", device, a)).toBeUndefined();
    }
    expect(responses).toHaveLength(3);
  });
});
