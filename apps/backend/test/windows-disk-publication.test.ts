import Fastify from "fastify";
import { createHash } from "node:crypto";
import { mkdtemp, rm, chmod, writeFile } from "node:fs/promises";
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
    if (init?.method === "POST")
      return new Response(null, {
        status: 202,
        headers: { location: url.pathname + "session" },
      });
    if (url.pathname.includes("/blobs/uploads/") && init?.method === "PUT") {
      blobs.set(
        url.searchParams.get("digest")!,
        new Blob([await (init.body as Blob).arrayBuffer()]),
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
    const release = await client.artifactSources.publish(
      "registry",
      {
        kind: "tool-pack",
        repository: "tools/sdk",
        tag: "tools",
        fileName: "tools.vhdx",
        declaration,
      },
      new Blob(["tool fixture"]),
      1,
    );
    const pinned = {
      origin,
      repository: release.repository,
      manifestDigest: release.digest,
    };
    const expected = digest("tool fixture");
    const payload = blobs.get(expected)!;
    blobs.set(expected, new Blob(["bad fixture"]));
    await expect(
      prewarmToolDisk(root, pinned, undefined, registry),
    ).rejects.toThrow(/declared content/);
    expect(await listCachedToolDisks(root)).toEqual([]);
    blobs.set(expected, payload);
    expect(await prewarmToolDisk(root, pinned, undefined, registry)).toBe(
      expected,
    );
    const offline = vi.fn<typeof fetch>().mockRejectedValue(Error("offline"));
    expect(await prewarmToolDisk(root, pinned, undefined, offline)).toBe(
      expected,
    );
    expect(offline).not.toHaveBeenCalled();
    expect(await listCachedToolDisks(root)).toEqual([expected]);
    const disk = join(root, expected.slice(7), "disk.vhdx");
    await chmod(disk, 0o600);
    await writeFile(disk, "replacement");
    expect(await listCachedToolDisks(root)).toEqual([]);
    await expect(
      prewarmToolDisk(root, pinned, undefined, offline),
    ).rejects.toThrow(/sealed|changed/);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
