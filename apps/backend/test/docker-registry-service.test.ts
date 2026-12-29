import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
} from "node:http";
import { duplexPair } from "node:stream";
import { expect, it, vi } from "vitest";
import { DockerRegistryRelays } from "../src/bootstrap/providers/runtime/docker-registry-relays.js";
import { createDockerRegistryService } from "../src/bootstrap/providers/runtime/docker-registry-service.js";
import { DeviceChannels } from "../src/entrypoints/device-channel/channels.js";

const source = "team/image";
const localRepository = "hitchlet/fixture";
const root = "/v2/" + localRepository + "/";
const manifestType = "application/vnd.oci.image.manifest.v1+json";
const indexType = "application/vnd.oci.image.index.v1+json";
const credentials = { username: "service", password: "upstream-fixture" };
const localCredential = { username: "daemon", password: "local-fixture" };
const auth = (value: { username: string; password: string }) =>
  "Basic " +
  Buffer.from(value.username + ":" + value.password).toString("base64");
const digest = (bytes: Buffer) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
const descriptor = (bytes: Buffer, mediaType: string) => ({
  digest: digest(bytes),
  mediaType,
  size: bytes.length,
});

it("keeps Moby auth padding and confirms release before reusing a listener", async () => {
  const origin = "https://registry.example";
  const channels = new DeviceChannels();
  vi.spyOn(channels, "withService").mockImplementation(
    (_id, _signal, _serve, use) => use("registry-fixture"),
  );
  let released = 0;
  vi.spyOn(channels, "openStream").mockImplementation(
    async (_id, _command, _signal, use) => {
      const [local, peer] = duplexPair();
      peer.once("data", (marker: Buffer) => {
        expect(marker).toEqual(Buffer.of(0));
        released++;
        peer.end('{"closed":true}\n');
      });
      peer.write('{"ready":true}\n');
      try {
        return await use(local);
      } finally {
        local.destroy();
        peer.destroy();
      }
    },
  );
  const relays = new DockerRegistryRelays(
    { find: async () => undefined, save: async () => true },
    { get: async () => JSON.stringify(credentials) },
    channels,
  );
  await relays.save(
    {
      source: {
        id: "registry",
        name: "Test Registry",
        origin,
        cacheOrigin: null,
        version: 1,
        hasCredential: true,
      },
      credentialRef: "registry-fixture",
    },
    0,
  );

  const relay = relays.forDevice("device", "engine");
  const hash = digest(Buffer.from("test artifact"));
  const target = {
    ref: "registry.example/team/image@" + hash,
    digest: hash,
    architecture: "arm64",
  };
  const varied = Array.from({ length: 32 }, (_, index) => ({
    ...target,
    ref: target.ref.replace("/team/image@", `/team/image-${index}@`),
  }));
  const signal = AbortSignal.timeout(4000);
  const paddings = new Set<number>();
  for (const member of [target, target, ...varied]) {
    await relay.withRegistry(member, signal, async (ref, headers) => {
      expect(ref).toBe(relay.reference(member));
      const authorization = headers?.["X-Registry-Auth"] ?? "";
      expect(authorization).toMatch(/^[A-Za-z0-9_-]+={0,2}$/u);
      expect(authorization.length % 4).toBe(0);
      const bytes = Buffer.from(authorization, "base64url");
      expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({
        username: "hitchlet",
        serveraddress: new URL("http://" + ref).host,
      });
      paddings.add(authorization.length - bytes.toString("base64url").length);
    });
  }
  expect(paddings.size).toBeGreaterThan(1);
  expect(released).toBe(2 + varied.length);
});

function request(
  service: ReturnType<typeof createDockerRegistryService>,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  const [connection, client] = duplexPair();
  const signal = options.signal ?? new AbortController().signal;
  const serving = service.serve(connection, signal);
  // The client owns its own HTTP errors. A cancelled stream can also end the
  // server's serving promise before the client consumes the response.
  void serving.catch(() => {});
  const result = new Promise<{
    status: number;
    headers: IncomingHttpHeaders;
    body: Buffer;
  }>((resolve, reject) => {
    const req = httpRequest(
      {
        path,
        hostname: "127.0.0.1",
        method: options.method ?? "GET",
        headers: { ...options.headers },
        signal,
        createConnection: () => client,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.once("error", reject);
    req.end();
  });
  return result.finally(() => {
    client.destroy();
    connection.destroy();
  });
}

it("serves only a pinned platform graph, preserves native Range and closes aborted reads", async () => {
  const layer = Buffer.from("streamed layer bytes");
  const cfg = Buffer.from(
    JSON.stringify({ os: "linux", architecture: "arm64" }),
  );
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: manifestType,
      config: descriptor(cfg, "application/vnd.oci.image.config.v1+json"),
      layers: [descriptor(layer, "application/vnd.oci.image.layer.v1.tar")],
    }),
  );
  const other = "sha256:" + "f".repeat(64);
  const index = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: indexType,
      manifests: [
        {
          ...descriptor(manifest, manifestType),
          platform: { os: "linux", architecture: "arm64" },
        },
        {
          digest: other,
          mediaType: manifestType,
          size: 31,
          platform: { os: "linux", architecture: "amd64" },
        },
      ],
    }),
  );
  const log: string[] = [];
  const requestedSlow = Promise.withResolvers<void>();
  const stoppedSlow = Promise.withResolvers<void>();
  const upstream = createServer((req, res) => {
    if (req.headers.authorization !== auth(credentials)) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end();
      return;
    }
    const ref = req.url?.split("/").at(-1);
    log.push((req.method ?? "") + " " + req.url);
    if (ref === digest(index) || ref === digest(manifest)) {
      const data = ref === digest(index) ? index : manifest;
      res
        .writeHead(200, {
          "Content-Type": data === index ? indexType : manifestType,
          "Content-Length": data.length,
        })
        .end(data);
    } else if (ref === digest(layer)) {
      expect(req.url).toBe("/v2/" + source + "/blobs/" + digest(layer));
      if (req.headers.range === "bytes=3-") {
        res
          .writeHead(206, {
            "Content-Length": layer.length - 3,
            "Content-Range": `bytes 3-${layer.length - 1}/${layer.length}`,
            "Accept-Ranges": "bytes",
            ETag: '"layer-revision"',
          })
          .end(layer.subarray(3));
      } else if (req.headers.range === "bytes=300-") {
        res
          .writeHead(416, { "Content-Range": "bytes */" + layer.length })
          .end();
      } else if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Length": layer.length }).end();
      } else {
        res.once("close", () => stoppedSlow.resolve());
        res
          .writeHead(200, { "Content-Length": layer.length })
          .write(layer.subarray(0, 2));
        requestedSlow.resolve();
      }
    } else {
      res.writeHead(404).end();
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string")
    throw new Error("Missing test address");
  try {
    const service = createDockerRegistryService(
      {
        origin: `http://127.0.0.1:${address.port}`,
        repository: source,
        localRepository,
        digest: digest(index),
        architecture: "arm64",
        credential: credentials,
        localCredential,
      },
      new AbortController().signal,
    );
    const headers = { Authorization: auth(localCredential) };
    const unauthenticated = await request(service, "/v2/");
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers["www-authenticate"]).toContain("Basic");
    expect((await request(service, "/v2/", { headers })).status).toBe(200);
    expect(
      (await request(service, root + "blobs/" + digest(layer), { headers }))
        .status,
    ).toBe(404);
    expect(log).toHaveLength(0);
    const head = await request(service, root + "manifests/" + digest(index), {
      method: "HEAD",
      headers,
    });
    expect(head).toMatchObject({
      status: 200,
      headers: { "docker-content-digest": digest(index) },
      body: Buffer.alloc(0),
    });
    expect(
      (await request(service, root + "manifests/" + digest(index), { headers }))
        .body,
    ).toEqual(index);
    expect(log).toHaveLength(1);
    expect(
      (await request(service, root + "manifests/" + other, { headers })).status,
    ).toBe(404);
    expect(
      (
        await request(service, root + "manifests/" + digest(manifest), {
          headers,
        })
      ).body,
    ).toEqual(manifest);
    expect(
      (
        await request(service, root + "blobs/" + digest(layer), {
          method: "HEAD",
          headers,
        })
      ).headers["content-length"],
    ).toBe(String(layer.length));
    const range = await request(service, root + "blobs/" + digest(layer), {
      headers: {
        ...headers,
        Range: "bytes=3-",
        "If-Range": '"layer-revision"',
      },
    });
    expect(range).toMatchObject({
      status: 206,
      headers: {
        "content-range": `bytes 3-${layer.length - 1}/${layer.length}`,
        etag: '"layer-revision"',
      },
      body: layer.subarray(3),
    });
    const outOfRange = await request(service, root + "blobs/" + digest(layer), {
      headers: { ...headers, Range: "bytes=300-" },
    });
    expect(outOfRange).toMatchObject({
      status: 416,
      headers: { "content-range": "bytes */" + layer.length },
    });
    expect(
      (
        await request(service, root + "manifests/" + digest(index), {
          method: "PUT",
          headers,
        })
      ).status,
    ).toBe(405);
    expect(
      (
        await request(service, "/v2/team/another/manifests/" + digest(index), {
          headers,
        })
      ).status,
    ).toBe(404);
    const stop = new AbortController();
    const reading = request(service, root + "blobs/" + digest(layer), {
      headers,
      signal: stop.signal,
    });
    const failed = expect(reading).rejects.toThrow();
    await requestedSlow.promise;
    stop.abort();
    await stoppedSlow.promise;
    await failed;
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

it("consumes a source redirect without exporting credentials or location and preserves a real refusal", async () => {
  const cfg = Buffer.from("config");
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: manifestType,
      layers: [],
      config: descriptor(cfg, "application/vnd.oci.image.config.v1+json"),
    }),
  );
  let denied = false;
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      if (url.host === "objects.example") {
        expect(headers.has("Authorization")).toBe(false);
        expect(headers.has("Cookie")).toBe(false);
        return new Response(cfg);
      }
      if (denied) {
        return new Response("credentials and origin details", {
          status: 403,
          headers: {
            "WWW-Authenticate": "upstream-only",
            Location: "https://secret.example",
          },
        });
      }
      if (!headers.has("Authorization")) {
        return new Response(null, {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="test"' },
        });
      }
      expect(headers.get("Authorization")).toBe(auth(credentials));
      if (url.pathname.includes("/manifests/")) {
        return new Response(manifest, {
          headers: { "Content-Type": manifestType },
        });
      }
      return new Response(null, {
        status: 307,
        headers: {
          Location: "https://objects.example/config?signature=fixture",
        },
      });
    });
  try {
    const service = createDockerRegistryService(
      {
        origin: "https://origin.example",
        repository: source,
        localRepository,
        digest: digest(manifest),
        architecture: "arm64",
        credential: credentials,
      },
      new AbortController().signal,
    );
    expect(
      (await request(service, root + "manifests/" + digest(manifest))).status,
    ).toBe(200);
    const blob = await request(service, root + "blobs/" + digest(cfg), {
      headers: { Cookie: "local-only" },
    });
    expect(blob.body).toEqual(cfg);
    expect(blob.headers.location).toBeUndefined();
    denied = true;
    const refusal = await request(service, root + "blobs/" + digest(cfg));
    expect(refusal.status).toBe(403);
    expect(refusal.body.toString()).toContain("DENIED");
    expect(refusal.body.toString()).not.toContain("credentials");
    expect(refusal.headers.location).toBeUndefined();
    expect(refusal.headers["www-authenticate"]).toBeUndefined();
  } finally {
    fetcher.mockRestore();
  }
});
