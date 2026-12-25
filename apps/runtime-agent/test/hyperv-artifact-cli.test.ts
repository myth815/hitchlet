import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { initializeHyperVNamespace } from "../src/hyperv-main.js";
import {
  prewarmToolDisk,
  listCachedToolDisks,
} from "../src/hyperv-tool-disks.js";

async function loopback(listener: RequestListener) {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || !address)
    throw Error("Missing test listener");
  return {
    origin: "http://127.0.0.1:" + address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

it("prewarms through a scoped Bearer registry and signed storage redirect, then reuses the cache through the compiled device entry point", async () => {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-prewarm-cli-"));
  const digest = (contents: string) =>
    "sha256:" + createHash("sha256").update(contents).digest("hex");
  const disk = "immutable small fixture";
  const info = JSON.stringify({
    name: "UE",
    version: "5.9",
    architecture: "amd64",
    os: "windows",
  });
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    artifactType: "application/vnd.hitchlet.toolpack.v1",
    layers: [
      {
        mediaType: "application/json",
        digest: digest(info),
        size: info.length,
        annotations: { "org.opencontainers.image.title": "manifest.json" },
      },
      {
        mediaType: "application/vnd.hitchlet.disk.vhdx",
        digest: digest(disk),
        size: disk.length,
      },
    ],
  });
  const storageReads: (string | undefined)[] = [];
  const tokens: { scope: string | null; credentials: string | undefined }[] =
    [];
  const storage = await loopback((request, response) => {
    storageReads.push(request.headers.authorization);
    response.end(disk);
  });
  const registry = await loopback((request, response) => {
    const url = new URL(request.url!, "http://" + request.headers.host);
    if (url.pathname === "/token") {
      tokens.push({
        scope: url.searchParams.get("scope"),
        credentials: request.headers.authorization,
      });
      response.end(JSON.stringify({ token: "pull-only" }));
    } else if (request.headers.authorization !== "Bearer pull-only") {
      response
        .writeHead(401, {
          "www-authenticate":
            'Bearer realm="' + url.origin + '/token",service="fixture"',
        })
        .end();
    } else if (url.pathname === "/v2/tools/ue/manifests/" + digest(manifest)) {
      response.end(manifest);
    } else if (url.pathname === "/v2/tools/ue/blobs/" + digest(info)) {
      response.end(info);
    } else if (url.pathname === "/v2/tools/ue/blobs/" + digest(disk)) {
      response
        .writeHead(307, { location: storage.origin + "/signed/blob" })
        .end();
    } else {
      response.writeHead(404).end();
    }
  });
  const args = [
    "--prewarm-tool-disk",
    registry.origin,
    "tools/ue",
    digest(manifest),
  ];
  const configFile = join(root, "runtime.json");
  const call = (argv: string[]) =>
    spawnSync(process.execPath, [resolve("dist/hyperv-main.js"), ...argv], {
      encoding: "utf8",
      env: { ...process.env, HITCHLET_HYPERV_RUNTIME_CONFIG: configFile },
      timeout: 5000,
    });
  try {
    try {
      const config = {
        installationId: "installation",
        runtimeIdentityId: "runtime",
        stateDirectory: join(root, "state"),
        workRoot: "E:\\Hitchlet\\VMs",
      };
      await initializeHyperVNamespace(config, async () => ({
        path: "e:\\hitchlet\\vms",
        device: "1",
        inode: "22",
      }));
      await writeFile(configFile, JSON.stringify(config));
      const cache = join(config.stateDirectory, "tool-disks");
      const credential = { username: "reader", password: "fixture" };
      await prewarmToolDisk(
        cache,
        {
          origin: registry.origin,
          repository: "tools/ue",
          manifestDigest: digest(manifest),
        },
        credential,
        fetch,
        async (path) => {
          expect(path.startsWith(cache + "-state")).toBe(true);
          expect(await readdir(cache)).toEqual([]);
          return { format: "VHDX", type: "Fixed", parentPath: null };
        },
      );
      expect(tokens.length).toBeGreaterThan(0);
      expect(
        tokens.every(
          (token) =>
            token.scope === "repository:tools/ue:pull" &&
            token.credentials ===
              "Basic " + Buffer.from("reader:fixture").toString("base64"),
        ),
      ).toBe(true);
      expect(storageReads).toEqual([undefined]);
      expect(await listCachedToolDisks(cache)).toEqual([digest(disk)]);
    } finally {
      await Promise.all([registry.close(), storage.close()]);
    }
    const credentialFile = join(root, "reader.json");
    await writeFile(
      credentialFile,
      JSON.stringify({ username: "reader", password: "fixture" }),
    );
    for (const argv of [args, [...args, credentialFile]]) {
      const result = call(argv);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(digest(disk));
    }
    for (const invalid of [
      args.slice(0, 3),
      [...args, credentialFile, "extra"],
      ["--unknown"],
    ]) {
      const result = call(invalid);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^Usage: .*--prewarm-tool-disk/u);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
