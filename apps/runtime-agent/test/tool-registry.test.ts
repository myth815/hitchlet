import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalEngine } from "../src/engine.js";
import { RuntimeToolPacks } from "../src/tool-packs.js";
import { ToolRegistry, toolRegistrySchema } from "../src/tool-registry.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true })),
  );
});

function sha(value: string) {
  return "sha256:" + createHash("sha256").update(value).digest("hex");
}

async function fixture(
  architecture = process.arch === "arm64" ? "arm64" : "amd64",
) {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-tool-pull-"));
  directories.push(directory);
  const release = JSON.stringify({
    name: "node",
    version: "24.22.3",
    architecture,
    activation: {
      schemaVersion: 1,
      defaultCommand: "node",
      commands: { node: { path: "bin/node", probe: ["--version"] } },
      environment: { NODE_HOME: "." },
    },
  });
  const image = "read-only disk fixture";
  const digest = sha(image);
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    artifactType: "application/vnd.hitchlet.toolpack.v1",
    layers: [
      {
        mediaType: "application/json",
        digest: sha(release),
        size: release.length,
        annotations: { "org.opencontainers.image.title": "manifest.json" },
      },
      {
        mediaType: "application/vnd.hitchlet.disk.ext4",
        digest,
        size: image.length,
      },
    ],
  });
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(manifest))
    .mockResolvedValueOnce(new Response(release));
  const registry = new ToolRegistry(
    toolRegistrySchema.parse({
      origin: "http://127.0.0.1:5000",
      releases: {
        [digest]: { repository: "tools/node", manifestDigest: sha(manifest) },
      },
    }),
    fetcher,
  );
  return {
    registry,
    directory,
    destination: join(directory, "node.ext4"),
    digest,
    manifestDigest: sha(manifest),
    image,
    fetcher,
  };
}

it("publishes one verified read-only download for concurrent requests", async () => {
  const f = await fixture();
  f.fetcher.mockResolvedValueOnce(new Response(f.image));
  await Promise.all([
    f.registry.download(f.digest, f.destination),
    f.registry.download(f.digest, f.destination),
  ]);
  expect(await readFile(f.destination, "utf8")).toBe(f.image);
  expect((await stat(f.destination)).mode & 0o777).toBe(0o444);
  expect(f.fetcher).toHaveBeenCalledTimes(3);
  expect(
    f.fetcher.mock.calls.every(([, options]) => options?.redirect === "error"),
  ).toBe(true);
});

it("loads activation from the requested immutable release even for the same disk", async () => {
  const f = await fixture();
  const source = { repository: "tools/node", manifestDigest: f.manifestDigest };
  const activation = await f.registry.declaration(f.digest, source);
  expect(activation.activation).toMatchObject({
    defaultCommand: "node",
    environment: { NODE_HOME: "." },
  });
  expect(String(f.fetcher.mock.calls[0]?.[0])).toBe(
    "http://127.0.0.1:5000/v2/tools/node/manifests/" + f.manifestDigest,
  );
  expect(f.fetcher).toHaveBeenCalledTimes(2);

  const stale = await fixture();
  await expect(
    stale.registry.declaration(stale.digest, {
      ...source,
      manifestDigest: "sha256:" + "0".repeat(64),
    }),
  ).rejects.toThrow(/pinned digest/);
  expect(stale.fetcher).toHaveBeenCalledTimes(1);
});

it("rejects a different release version even after activation was cached", async () => {
  const f = await fixture();
  const runtime = new RuntimeToolPacks(
    {
      installationId: "fixture",
      runtimeIdentityId: "runtime",
      nativeEngineId: "engine",
    },
    new LocalEngine({
      dockerHost: "unix:///var/run/docker.sock",
      nativeEngineId: "engine",
      ipv6SysctlRoot: "/proc/sys/net/ipv6/conf",
    }),
    { directory: f.directory, packs: {}, registry: f.registry },
  );
  const release = {
    version: "24.22.3",
    digest: f.digest,
    source: { repository: "tools/node", manifestDigest: f.manifestDigest },
  };
  await expect(
    runtime["loadActivation"](f.directory, release, true),
  ).resolves.toMatchObject({ defaultCommand: "node" });
  await expect(
    runtime["loadActivation"](
      f.directory,
      { ...release, version: "22.0.0" },
      true,
    ),
  ).rejects.toThrow(/another tool version/);
  await expect(
    runtime["loadActivation"](f.directory, release, false),
  ).resolves.toMatchObject({ defaultCommand: "node" });
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

it("restores a verified OCI declaration offline and fetches the disk only once", async () => {
  const f = await fixture();
  const source = { repository: "tools/node", manifestDigest: f.manifestDigest };
  await f.registry.declaration(f.digest, source, f.directory);
  f.fetcher.mockResolvedValueOnce(new Response(f.image));
  await f.registry.download(f.digest, f.destination, source, f.directory);
  expect(f.fetcher).toHaveBeenCalledTimes(3);

  const offline = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
  const restarted = new ToolRegistry(
    toolRegistrySchema.parse({ origin: "http://127.0.0.1:5000", releases: {} }),
    offline,
  );
  await expect(
    restarted.declaration(f.digest, source, f.directory),
  ).resolves.toMatchObject({ version: "24.22.3" });
  expect(offline).not.toHaveBeenCalled();
  await expect(
    restarted.declaration(sha("different disk"), source, f.directory),
  ).rejects.toThrow(/could not be reached/);
  await expect(
    restarted.declaration(
      f.digest,
      { ...source, repository: "other/repository" },
      f.directory,
    ),
  ).rejects.toThrow(/could not be reached/);
});

it("keeps a partial or different disk out of the cache", async () => {
  const f = await fixture();
  f.fetcher.mockResolvedValueOnce(new Response("different disk fixture"));
  await expect(f.registry.download(f.digest, f.destination)).rejects.toThrow(
    /declared content/,
  );
  expect(await readdir(f.directory)).toEqual([]);
});

it("rejects a mismatched platform before fetching its disk", async () => {
  const f = await fixture(process.arch === "arm64" ? "amd64" : "arm64");
  await expect(f.registry.download(f.digest, f.destination)).rejects.toThrow(
    /Runtime platform/,
  );
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(await readdir(f.directory)).toEqual([]);
});
