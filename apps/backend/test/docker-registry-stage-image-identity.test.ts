import { expect, it, vi } from "vitest";
import type { DockerEngineTransport } from "@hitchlet/provider-docker";
import { stageDockerSystemPin } from "../src/bootstrap/providers/runtime/docker-registry-staging.js";
const config = "sha256:" + "a".repeat(64),
  manifest = "sha256:" + "b".repeat(64),
  foreign = "sha256:" + "c".repeat(64);
const ids = [config, manifest],
  replica = "00000000-0000-4000-8000-000000000001";
const signal = new AbortController().signal;
const native = (id: string) =>
  Response.json({ Id: id, Size: 12, Os: "linux", Architecture: "amd64" });
function fixture(actual: string, existing?: string, changed?: string) {
  const calls: string[] = [];
  let tag = existing;
  const transport = {
    send: async ({ method, path }: { method: string; path: string }) => {
      calls.push(method + " " + path);
      if (method === "POST") {
        tag = changed ?? actual;
        return new Response(null, { status: 201 });
      }
      return tag ? native(tag) : new Response(null, { status: 404 });
    },
  } as DockerEngineTransport;
  const pull = vi.fn(async () => native(actual));
  return {
    calls,
    pull,
    run: () =>
      stageDockerSystemPin(transport, signal, replica, ids, "amd64", pull),
  };
}
it.each([config, manifest])(
  "tags and records observed exact classic/containerd identity %s",
  async (actual) => {
    const f = fixture(actual);
    expect((await f.run()).Id).toBe(actual);
    expect(f.calls[1]).toContain(
      "POST images/" + encodeURIComponent(actual) + "/tag?",
    );
    expect(f.calls).toHaveLength(3);
    expect(f.pull).toHaveBeenCalledOnce();
    expect((await f.run()).Id).toBe(actual);
    expect(f.pull).toHaveBeenCalledOnce();
  },
);
it("refuses a different image ID before mutation or after changed tag readback", async () => {
  const f = fixture(foreign);
  await expect(f.run()).rejects.toThrow("pending");
  expect(f.calls).toHaveLength(1);
  const existing = fixture(config, foreign);
  await expect(existing.run()).rejects.toThrow("pending");
  expect(existing.pull).not.toHaveBeenCalled();
  const changed = fixture(manifest, undefined, config);
  await expect(changed.run()).rejects.toThrow("pending");
  expect(changed.calls).toHaveLength(3);
});
