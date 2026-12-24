import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import https from "node:https";
import {
  RuntimeAgentHttpTransport,
  RuntimeAgentTransportError,
  type RuntimeNetworkCredentials,
  RuntimeNetworkHttpClient,
} from "@hitchlet/runtime-client";
import {
  runtimeStorageRequestSchema,
  type RuntimeStorageRequest,
} from "@hitchlet/contracts/internal";

let directory: string,
  server: https.Server,
  baseUrl: string,
  cert: Buffer,
  key: Buffer;
let sampleTime = 1,
  mismatch:
    | keyof Pick<
        RuntimeStorageRequest,
        "requestId" | "installationId" | "runtimeIdentityId" | "nativeEngineId"
      >
    | undefined,
  drip = false,
  interrupt = false;
const timers = new Set<ReturnType<typeof setInterval>>();
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "hitchlet-storage-client-tls-"));
  const keyPath = join(directory, "key.pem"),
    certPath = join(directory, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1,IP:127.0.0.2",
    ],
    { stdio: "ignore" },
  );
  cert = await readFile(certPath);
  key = await readFile(keyPath);
  server = https.createServer(
    { key, cert, ca: cert, requestCert: true, rejectUnauthorized: true },
    (request, response) => {
      if (request.headers.authorization !== "Bearer fixture-token") {
        response.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        if (request.url === "/v1/tool-pack-actions") {
          const job = setTimeout(() => {
            response.writeHead(200).end(JSON.stringify({ ready: true }));
          }, 100);
          response.on("close", () => clearTimeout(job));
          return;
        }
        if (interrupt) {
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"pending":"', () => response.destroy());
          return;
        }
        if (drip) {
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"pending":"');
          const timer = setInterval(() => response.write("x"), 10);
          timers.add(timer);
          response.on("close", () => {
            clearInterval(timer);
            timers.delete(timer);
          });
          return;
        }
        const input = runtimeStorageRequestSchema.parse(
          JSON.parse(Buffer.concat(chunks).toString("utf8")),
        );
        const result = {
          requestId: input.requestId,
          installationId: input.installationId,
          runtimeIdentityId: input.runtimeIdentityId,
          nativeEngineId: input.nativeEngineId,
          observedAtMs: sampleTime,
          controllerEpoch: 7,
          imageStore: { root: "/fixture/docker-root", availableMiB: 50000 },
          inventory: null,
          mounts: [],
        };
        if (mismatch) result[mismatch] = randomUUID();
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(result));
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing address");
  baseUrl = `https://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  for (const timer of timers) clearInterval(timer);
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});
function client(timeoutMs = 1000, token = "fixture-token") {
  return new RuntimeNetworkHttpClient({
    baseUrl,
    timeoutMs,
    loadCredentials: async () => ({ token, ca: cert, cert, key }),
  });
}
function request() {
  return {
    requestId: randomUUID(),
    installationId: "installation",
    runtimeIdentityId: "runtime",
    nativeEngineId: "engine",
    mounts: [],
  };
}
it("uses the cleanup claim instead of the global HTTPS socket timeout", async () => {
  const original = https.globalAgent.options.timeout;
  https.globalAgent.options.timeout = 30;
  const transport = new RuntimeAgentHttpTransport({
    baseUrl,
    loadCredentials: async () => ({
      token: "fixture-token",
      ca: cert,
      cert,
      key,
    }),
  });
  try {
    await expect(
      transport.exchangeJson(
        "/v1/tool-pack-actions",
        {},
        {
          signal: new AbortController().signal,
        },
      ),
    ).resolves.toEqual({ ready: true });
    await expect(
      transport.exchangeJson(
        "/v1/tool-pack-actions",
        {},
        {
          signal: AbortSignal.timeout(20),
        },
      ),
    ).rejects.toMatchObject({ retryable: true });
  } finally {
    https.globalAgent.options.timeout = original;
  }
});

it("dials the current address and verifies the certificate against the configured authority", async () => {
  const storageAt = (authority: string) =>
    new RuntimeNetworkHttpClient({
      baseUrl: baseUrl.replace("127.0.0.1", authority),
      dialHost: "127.0.0.1",
      loadCredentials: async () => ({
        token: "fixture-token",
        ca: cert,
        cert,
        key,
      }),
    });
  const input = request();
  await expect(
    storageAt("127.0.0.2").storageFacts(input),
  ).resolves.toMatchObject({
    requestId: input.requestId,
  });
  await expect(
    storageAt("127.0.0.3").storageFacts(input),
  ).rejects.toMatchObject({ retryable: false });
});

it("bounds credential loading before the HTTPS request and can read over TLS on retry", async () => {
  const deferred = Promise.withResolvers<RuntimeNetworkCredentials>();
  const credentials = { token: "fixture-token", ca: cert, cert, key };
  let nextLoad = false;
  let requests = 0;
  const count = () => {
    requests++;
  };
  server.on("request", count);
  const transport = new RuntimeAgentHttpTransport({
    baseUrl,
    timeoutMs: 40,
    loadCredentials: async () => (nextLoad ? credentials : deferred.promise),
  });
  const watchdog = setTimeout(
    () =>
      deferred.reject(new Error("The credential reader outlasted the request")),
    400,
  );
  try {
    await expect(
      transport.exchangeJson("/v1/storage-facts", request()),
    ).rejects.toMatchObject({
      name: RuntimeAgentTransportError.name,
      retryable: true,
    });
    expect(requests).toBe(0);
    deferred.resolve(credentials);
    nextLoad = true;
    const retried = request();
    await expect(
      transport.exchangeJson("/v1/storage-facts", retried, 1000),
    ).resolves.toMatchObject({
      requestId: retried.requestId,
    });
    expect(requests).toBe(1);
  } finally {
    clearTimeout(watchdog);
    deferred.resolve(credentials);
    server.off("request", count);
  }
});

describe("authenticated storage receipt clock over real HTTPS", () => {
  it.each([10, 5000, 60000, -60000])(
    "uses controller receipt time with remote sample offset %ims",
    async (offset) => {
      mismatch = undefined;
      drip = false;
      sampleTime = Date.now() + offset;
      const start = Date.now(),
        result = await client().storageFacts(request());
      expect(result.observedAtMs).toBe(sampleTime);
      expect(result.receivedAtMs).toBeGreaterThanOrEqual(start);
      expect(result.receivedAtMs).toBeLessThanOrEqual(Date.now());
    },
  );
  it.each([
    "requestId",
    "installationId",
    "runtimeIdentityId",
    "nativeEngineId",
  ] as const)("still rejects mismatching %s", async (field) => {
    mismatch = field;
    drip = false;
    sampleTime = Date.now() + 5000;
    await expect(client().storageFacts(request())).rejects.toThrow(
      "identity mismatch",
    );
    mismatch = undefined;
  });
  it("rejects a revoked bearer even with matching nonce and clock", async () => {
    mismatch = undefined;
    drip = false;
    await expect(
      client(1000, "revoked-token").storageFacts(request()),
    ).rejects.toThrow("HTTP 401");
  });
  it("reports an interrupted authenticated response as retryable", async () => {
    interrupt = true;
    try {
      const failure = await client()
        .storageFacts(request())
        .catch((error) => error);
      expect(failure).toBeInstanceOf(RuntimeAgentTransportError);
      expect(failure).toMatchObject({ retryable: true });
    } finally {
      interrupt = false;
    }
    await expect(client().storageFacts(request())).resolves.toHaveProperty(
      "imageStore",
    );
  });
  it("retains the safe certificate-expiry code from a rejected TLS handshake", async () => {
    const keyPath = join(directory, "key.pem");
    const certificate = join(directory, "cert.pem");
    const config = join(directory, "expired.cnf");
    const requestFile = join(directory, "expired.csr");
    const expiredFile = join(directory, "expired.pem");
    const serial = join(directory, "expired.serial");
    const index = join(directory, "expired.index");
    await Promise.all([
      writeFile(serial, "01\n"),
      writeFile(index, ""),
      writeFile(
        config,
        `[ca]\ndefault_ca=fixture\n[fixture]\ndatabase=${index}\nserial=${serial}\nnew_certs_dir=${directory}\ndefault_md=sha256\npolicy=subject\n[subject]\ncommonName=supplied\n[server]\nsubjectAltName=IP:127.0.0.1\n`,
      ),
    ]);
    const openssl = (...args: string[]) =>
      execFileSync("openssl", args, { stdio: "ignore" });
    openssl(
      "req",
      "-new",
      "-key",
      keyPath,
      "-subj",
      "/CN=localhost",
      "-out",
      requestFile,
    );
    openssl(
      "ca",
      "-batch",
      "-selfsign",
      "-config",
      config,
      "-keyfile",
      keyPath,
      "-cert",
      certificate,
      "-in",
      requestFile,
      "-startdate",
      "20000101000000Z",
      "-enddate",
      "20000102000000Z",
      "-extensions",
      "server",
      "-notext",
      "-out",
      expiredFile,
    );
    const expired = await readFile(expiredFile);
    const endpoint = https.createServer({ key, cert: expired });
    try {
      await new Promise<void>((resolve, reject) => {
        endpoint.once("error", reject);
        endpoint.listen(0, "127.0.0.1", resolve);
      });
      const address = endpoint.address();
      if (!address || typeof address === "string")
        throw new Error("missing address");
      const verifier = new RuntimeNetworkHttpClient({
        baseUrl: `https://127.0.0.1:${address.port}`,
        timeoutMs: 1000,
        loadCredentials: async () => ({
          token: "fixture-token",
          ca: expired,
          cert,
          key,
        }),
      });
      await expect(verifier.storageFacts(request())).rejects.toMatchObject({
        name: "RuntimeAgentTransportError",
        retryable: false,
        code: "CERT_HAS_EXPIRED",
      });
    } finally {
      endpoint.closeAllConnections();
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    }
  });
  it("enforces the complete request deadline even while authenticated response bytes keep arriving", async () => {
    mismatch = undefined;
    drip = true;
    const start = Date.now();
    await expect(client(80).storageFacts(request())).rejects.toThrow(
      "request failed",
    );
    expect(Date.now() - start).toBeLessThan(1500);
    drip = false;
  });
});

it("uses the tool action's authorized deadline instead of the transport default", async () => {
  const transport = new RuntimeAgentHttpTransport({
    baseUrl,
    timeoutMs: 25,
    loadCredentials: async () => ({
      token: "fixture-token",
      ca: cert,
      cert,
      key,
    }),
  });
  await expect(
    transport.exchangeJson(
      "/v1/tool-pack-actions",
      {},
      {
        deadlineMs: Date.now() + 20 * 60_000,
      },
    ),
  ).resolves.toEqual({ ready: true });
  await expect(
    transport.exchangeJson("/v1/tool-pack-actions", {}),
  ).rejects.toMatchObject({
    retryable: true,
  });
  await expect(
    transport.exchangeJson(
      "/v1/tool-pack-actions",
      {},
      {
        deadlineMs: Date.now() - 1,
      },
    ),
  ).rejects.toMatchObject({ retryable: true });
});
