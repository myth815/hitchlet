import Fastify from "fastify";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  chmod,
  utimes,
  writeFile,
} from "node:fs/promises";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { HitchletClient } from "@hitchlet/sdk";
import { ArtifactSources, NativeOciRegistry } from "@hitchlet/images";
import { registerArtifactSourceRoutes } from "../src/entrypoints/http/artifact-source-routes.js";
import {
  prewarmToolDisk,
  listCachedToolDisks,
} from "../../runtime-agent/src/hyperv-tool-disks.js";

it("publishes through the SDK and HTTP controller, downloads a template and reuses an independently pinned disk offline", async () => {
  const origin = "http://127.0.0.1:5555";
  const blobs = new Map<string, Blob>();
  const manifests = new Map<string, string>();
  const digest = (data: string) =>
    "sha256:" + createHash("sha256").update(data).digest("hex");
  const registry = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const key = url.pathname.split("/").at(-1)!;
    if (url.pathname === "/v2/_catalog")
      return Response.json({ repositories: ["vm/dev", "tools/sdk"] });
    if (url.pathname.endsWith("/tags/list"))
      return Response.json({
        name: url.pathname.split("/").slice(2, -2).join("/"),
        tags: [url.pathname.includes("/tools/sdk/") ? "tools" : "os"],
      });
    if (init?.method === "POST")
      return new Response(null, {
        status: 202,
        headers: { location: url.pathname + "session" },
      });
    if (url.pathname.includes("/blobs/uploads/") && init?.method === "PUT") {
      blobs.set(
        url.searchParams.get("digest")!,
        new Blob([await new Response(init.body).arrayBuffer()]),
      );
      return new Response(null, { status: 201 });
    }
    if (url.pathname.includes("/manifests/")) {
      if (init?.method === "PUT") {
        const document = String(init.body);
        manifests.set(key, document);
        manifests.set(digest(document), document);
        return new Response(null, { status: 201 });
      }
      return new Response(manifests.get(key), {
        status: manifests.has(key) ? 200 : 404,
      });
    }
    return new Response(blobs.get(key), { status: blobs.has(key) ? 200 : 404 });
  });
  const sources = new ArtifactSources(
    {
      find: async () => ({
        source: {
          id: "registry",
          name: "test",
          origin,
          cacheOrigin: null,
          hasCredential: false,
          version: 1,
        },
        credentialRef: null,
      }),
      save: vi.fn(),
    },
    new NativeOciRegistry(registry),
  );
  const app = Fastify();
  const root = await mkdtemp(join(tmpdir(), "hitchlet-tool-disk-"));
  const cache = join(root, "tool-disks");
  const inspectVhd = vi.fn(async (_path: string) => ({
    format: "VHDX",
    type: "Dynamic",
    parentPath: "",
  }));
  try {
    registerArtifactSourceRoutes(app, sources, async () => {});
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new HitchletClient(address, {
      auth: { kind: "cookie", csrfToken: "fixture" },
    });
    const declaration = {
      name: "dev",
      version: "1",
      architecture: "amd64",
      os: "windows",
    } as const;
    const template = await client.artifactSources.publish(
      "registry",
      {
        kind: "vm-template",
        repository: "vm/dev",
        tag: "os",
        fileName: "vm.tar",
        declaration,
      },
      new Blob(["template fixture"]),
      1,
    );
    const path = client.artifactSources.templateDownloadPath("registry", {
      repository: template.repository,
      digest: template.digest,
    });
    expect(await (await fetch(address + path)).text()).toBe("template fixture");
    const localVhdx = join(root, "sample.vhdx");
    await writeFile(localVhdx, "tool fixture");
    const release = await client.artifactSources.publish(
      "registry",
      {
        kind: "tool-pack",
        repository: "tools/sdk",
        tag: "tools",
        fileName: "tools.vhdx",
        declaration,
      },
      createReadStream(localVhdx),
      1,
    );
    const pinned = {
      origin,
      repository: release.repository,
      manifestDigest: release.digest,
    };
    const expected = digest("tool fixture");
    const catalogue = await client.artifactSources.listForDisplay();
    expect(
      catalogue.artifacts.find(
        (entry) => entry.repository === release.repository,
      ),
    ).toMatchObject({
      digest: release.digest,
      windowsToolDiskDigest: expected,
    });
    const payload = blobs.get(expected)!;
    blobs.set(expected, new Blob(["bad fixture"]));
    await expect(
      prewarmToolDisk(cache, pinned, undefined, registry, inspectVhd),
    ).rejects.toThrow(/declared content/);
    expect(await listCachedToolDisks(cache)).toEqual([]);
    blobs.set(expected, payload);
    expect(inspectVhd).not.toHaveBeenCalled();
    for (const invalid of [
      { format: "VHD", type: "Dynamic", parentPath: "" },
      { format: "VHDX", type: "Differencing", parentPath: "parent.vhdx" },
    ]) {
      inspectVhd.mockResolvedValueOnce(invalid);
      await expect(
        prewarmToolDisk(cache, pinned, undefined, registry, inspectVhd),
      ).rejects.toThrow(/standalone/);
      expect(await readdir(cache)).toEqual([]);
      expect(await readdir(cache + "-state")).toEqual(["releases"]);
    }
    await expect(
      prewarmToolDisk(
        cache,
        pinned,
        undefined,
        registry,
        inspectVhd,
        async () => {
          throw Error("fixture: cannot inherit the public cache DACL");
        },
      ),
    ).rejects.toThrow(/DACL/);
    expect(await listCachedToolDisks(cache)).toEqual([]);
    expect(
      await readFile(join(cache, expected.slice(7), "disk.vhdx"), "utf8"),
    ).toBe("tool fixture");
    const offline = vi.fn<typeof fetch>().mockRejectedValue(Error("offline"));
    const preparedAcl = vi.fn(async () => {});
    expect(
      await prewarmToolDisk(
        cache,
        pinned,
        undefined,
        offline,
        inspectVhd,
        preparedAcl,
      ),
    ).toBe(expected);
    expect(preparedAcl).toHaveBeenCalledWith(join(cache, expected.slice(7)));
    const inspections = inspectVhd.mock.calls.length;
    expect(
      await prewarmToolDisk(
        cache,
        pinned,
        undefined,
        offline,
        inspectVhd,
        preparedAcl,
      ),
    ).toBe(expected);
    expect(inspectVhd.mock.calls).toHaveLength(inspections);
    expect(preparedAcl).toHaveBeenCalledTimes(1);
    expect(offline).not.toHaveBeenCalled();
    expect(await listCachedToolDisks(cache)).toEqual([expected]);
    const disk = join(cache, expected.slice(7), "disk.vhdx");
    const proofPath = join(cache, expected.slice(7), "seal.json");
    const { vhdType, ...incomplete } = JSON.parse(
      await readFile(proofPath, "utf8"),
    );
    expect(vhdType).toBe("Dynamic");
    await writeFile(proofPath, JSON.stringify(incomplete));
    expect(await listCachedToolDisks(cache)).toEqual([]);
    inspectVhd.mockResolvedValueOnce({
      format: "VHD",
      type: "Dynamic",
      parentPath: "",
    });
    await expect(
      prewarmToolDisk(cache, pinned, undefined, offline, inspectVhd),
    ).rejects.toThrow(/standalone/);
    expect(await listCachedToolDisks(cache)).toEqual([]);
    await expect(
      prewarmToolDisk(cache, pinned, undefined, offline, inspectVhd),
    ).resolves.toBe(expected);
    expect(await listCachedToolDisks(cache)).toEqual([expected]);
    expect(offline).not.toHaveBeenCalled();
    // Explicit prewarm must detect altered bytes even when the host restores mtime.
    const timestamp = new Date("2026-01-01T00:00:00Z");
    await chmod(disk, 0o600);
    await utimes(disk, timestamp, timestamp);
    await chmod(disk, 0o444);
    await prewarmToolDisk(cache, pinned, undefined, offline, inspectVhd);
    await chmod(disk, 0o600);
    await writeFile(disk, "bad fixture");
    await utimes(disk, timestamp, timestamp);
    await chmod(disk, 0o444);
    await expect(
      prewarmToolDisk(cache, pinned, undefined, offline, inspectVhd),
    ).rejects.toThrow("changed");
    await chmod(disk, 0o600);
    await writeFile(disk, "replacement");
    expect(await listCachedToolDisks(cache)).toEqual([]);
    await expect(
      prewarmToolDisk(cache, pinned, undefined, offline, inspectVhd),
    ).rejects.toThrow(/sealed|changed/);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("sends HTTP 102 while waiting on Registry storage and sends the final publication receipt on the same connection", async () => {
  const entered = Promise.withResolvers<void>();
  const stored = Promise.withResolvers<void>();
  const registry = new NativeOciRegistry(vi.fn());
  const hash = "sha256:" + "a".repeat(64);
  vi.spyOn(registry, "publish").mockImplementation(
    async (_origin, input, upload) => {
      entered.resolve();
      await stored.promise;
      return {
        digest: hash,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        kind: input.kind,
        sizeBytes: upload.bytes.size,
      };
    },
  );
  const sources = new ArtifactSources(
    {
      find: async () => ({
        source: {
          id: "registry",
          name: "test",
          origin: "http://127.0.0.1:1",
          cacheOrigin: null,
          hasCredential: false,
          version: 1,
        },
        credentialRef: null,
      }),
      save: vi.fn(),
    },
    registry,
  );
  const app = Fastify();
  try {
    registerArtifactSourceRoutes(app, sources, async () => {});
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const metadata = {
      kind: "tool-pack",
      repository: "tools/ue",
      tag: "frozen",
      fileName: "ue.vhdx",
      declaration: {
        name: "UE",
        version: "5.9",
        os: "windows",
        architecture: "amd64",
      },
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const client = httpRequest(
      address + "/v1/admin/artifact-sources/registry/publications",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Hitchlet-Artifact": Buffer.from(JSON.stringify(metadata)).toString(
            "base64url",
          ),
          "If-Match": "1",
        },
      },
    );
    const progress = once(client, "information");
    const complete = once(client, "response");
    client.end("payload");
    await entered.promise;
    vi.advanceTimersByTime(60_000);
    expect((await progress)[0].statusCode).toBe(102);
    stored.resolve();
    const [response] = await complete;
    expect(response.statusCode).toBe(201);
    const pieces = [];
    for await (const bytes of response) pieces.push(bytes);
    expect(JSON.parse(Buffer.concat(pieces).toString("utf8"))).toMatchObject({
      digest: hash,
      reference: "frozen",
      sizeBytes: 7,
    });
  } finally {
    stored.resolve();
    vi.useRealTimers();
    await app.close();
  }
});
