import { expect, it } from "vitest";
import type { DockerEngineTransport } from "@hitchlet/provider-docker";
import { openDockerExactContentFile as open } from "../src/bootstrap/providers/runtime/docker-checkout-file.js";

function fixture(mode = 0x800001ed, linkTarget = "", mismatch = false) {
  const calls: string[] = [];
  const body = Buffer.alloc(2048);
  body.write("data", 0);
  body.write("00000000012\0", 124);
  body.write("0", 156);
  body.fill(32, 148, 156);
  body.write(
    body
      .subarray(0, 512)
      .reduce((n, b) => n + b, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
    8,
  );
  body.write("0123456789", 512);
  const headers = (
    name: string,
    size: number,
    mode: number,
    linkTarget: string,
  ) => ({
    "x-docker-container-path-stat": Buffer.from(
      JSON.stringify({ name, size, mode, linkTarget }),
    ).toString("base64"),
  });
  const transport: DockerEngineTransport = {
    async send(input) {
      const path = decodeURIComponent(input.path.split("=")[1]!);
      calls.push(input.method + " " + path);
      if (path === "/workspace/sub")
        return new Response(null, {
          headers: headers("sub", 4096, mode, linkTarget),
        });
      if (path === "/workspace/sub/data")
        return new Response(input.method === "HEAD" ? null : body, {
          headers: headers(
            "data",
            mismatch && input.method === "GET" ? 11 : 10,
            0x1a4,
            "",
          ),
        });
      throw Error("Unexpected native request");
    },
  };
  return { transport, calls };
}
it("point stat of each ancestor then exact file only; no unrelated filesystem payload", async () => {
  const { transport, calls } = fixture();
  const entries = await open(
    transport,
    "private",
    "/workspace",
    "sub/data",
    new AbortController().signal,
  );
  const e = await entries.next();
  expect(e.value).toMatchObject({ name: "sub/data", size: 10 });
  const chunks = [];
  for await (const chunk of e.value!.data()) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString()).toBe("0123456789");
  await entries.return(undefined);
  expect(calls).toEqual([
    "HEAD /workspace/sub",
    "HEAD /workspace/sub/data",
    "GET /workspace/sub/data",
  ]);
});
it("symlink ancestor denied before child lookup; changed stat rejected without whole archive", async () => {
  const linked = fixture(0x080001ff, "/etc");
  await expect(
    open(
      linked.transport,
      "private",
      "/workspace",
      "sub/data",
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(linked.calls).toEqual(["HEAD /workspace/sub"]);
  const changed = fixture(undefined, undefined, true);
  await expect(
    open(
      changed.transport,
      "private",
      "/workspace",
      "sub/data",
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
});
it("runtime-generated or unsafe system view paths cannot escape into helper mounts", async () => {
  const { transport, calls } = fixture();
  for (const p of [
    "etc/hosts",
    "proc/self/status",
    "dev/null",
    "sys/kernel",
    "/.dockerenv",
  ])
    await expect(
      open(transport, "private", "", p, new AbortController().signal),
    ).rejects.toBeDefined();
  expect(calls).toEqual([]);
});
