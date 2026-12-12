import {
  registerConsumerTunnel,
  type ConsumerTunnel,
} from "./consumer-tunnel.js";
import type { RuntimeStorageFacts } from "./storage.js";
import type { RuntimeWorkloadFacts } from "./workloads.js";
import type { RuntimeToolPacks } from "./tool-packs.js";
import {
  RuntimeLeaseProfileSchema,
  RuntimeLeaseProfileV3Schema,
  RuntimeLeaseProfileV1Schema,
  RuntimeLeaseProfileV1ReceiptSchema,
  RuntimeProfileOomSchema,
  RuntimeSystemProfileRequestSchema,
} from "@hitchlet/contracts/lease-monitoring";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import {
  runtimeStorageRequestSchema,
  runtimeNetworkCommandSchema,
  runtimeNetworkResultSchema,
  runtimeWorkloadRequestSchema,
  runtimeToolPackActionSchema,
} from "@hitchlet/contracts/internal";
import { equalSecret } from "./canonical.js";
import { SystemProfileLocationError } from "./engine.js";
import type { NetworkWorker } from "./worker.js";
import { runtimeFailure } from "./diagnostic.js";
import { withToolRequestDeadline } from "./command-exec.js";

export type ServerConfig = Readonly<{
  host: string;
  port: number;
  tokenFile: string;
  caFile: string;
  certFile: string;
  keyFile: string;
}>;

export async function createRuntimeServer(
  config: ServerConfig,
  worker: NetworkWorker,
  storage?: RuntimeStorageFacts,
  workloads?: RuntimeWorkloadFacts,
  toolPacks?: Pick<RuntimeToolPacks, "execute" | "profile"> &
    Partial<Pick<RuntimeToolPacks, "sampleSystem">>,
  consumerTunnel?: ConsumerTunnel,
): Promise<https.Server & { closeConsumerTunnels?: () => void }> {
  const [tokenText, ca, cert, key] = await Promise.all([
    readFile(config.tokenFile, "utf8"),
    readFile(config.caFile),
    readFile(config.certFile),
    readFile(config.keyFile),
  ]);
  const token = tokenText.trim();
  if (!token || token.includes("\n"))
    throw new Error("Runtime Agent token file is empty or invalid");
  const server = https.createServer(
    { key, cert, ca, requestCert: true, rejectUnauthorized: true },
    (request, response) => {
      void (async () => {
        if (
          request.method !== "POST" ||
          (request.url !== "/v1/network-actions" &&
            request.url !== "/v1/storage-facts" &&
            request.url !== "/v1/workload-facts" &&
            request.url !== "/v1/tool-pack-actions" &&
            request.url !== "/v1/lease-profile" &&
            request.url !== "/v2/lease-profile" &&
            request.url !== "/v3/lease-profile" &&
            request.url !== "/v1/system-profile")
        ) {
          response.writeHead(404).end();
          return;
        }
        const authorization = request.headers.authorization ?? "";
        const received = authorization.startsWith("Bearer ")
          ? authorization.slice(7)
          : "";
        if (!equalSecret(received, token)) {
          response.writeHead(401).end();
          return;
        }
        let raw = "";
        for await (const chunk of request) {
          raw += chunk.toString("utf8");
          if (raw.length > 256 * 1024) {
            response.writeHead(413).end();
            return;
          }
        }
        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          response.writeHead(400).end();
          return;
        }
        if (request.url === "/v1/system-profile") {
          const input = RuntimeSystemProfileRequestSchema.safeParse(json);
          const collect = toolPacks?.sampleSystem?.bind(toolPacks);
          if (!input.success || !collect) {
            response.writeHead(input.success ? 404 : 400).end();
            return;
          }
          try {
            const value = await withToolRequestDeadline(response, () =>
              collect(input.data),
            );
            if (!response.destroyed)
              response
                .writeHead(200, {
                  "content-type": "application/json",
                  "cache-control": "no-store",
                })
                .end(JSON.stringify(value));
          } catch (error) {
            if (!response.destroyed)
              response
                .writeHead(
                  error instanceof SystemProfileLocationError ? 404 : 503,
                )
                .end();
          }
          return;
        }
        if (
          request.url === "/v1/lease-profile" ||
          request.url === "/v2/lease-profile" ||
          request.url === "/v3/lease-profile"
        ) {
          const legacy = request.url === "/v1/lease-profile";
          const boundedClock = request.url === "/v3/lease-profile";
          const schema = boundedClock
            ? RuntimeLeaseProfileV3Schema
            : legacy
              ? RuntimeLeaseProfileV1Schema
              : RuntimeLeaseProfileSchema;
          const input = schema.safeParse(json);
          if (!input.success || !toolPacks) {
            response.writeHead(400).end();
            return;
          }
          try {
            const result = await withToolRequestDeadline(response, () =>
              toolPacks.profile(input.data, boundedClock),
            );
            if (!response.destroyed) {
              const payload = legacy
                ? RuntimeLeaseProfileV1ReceiptSchema.parse({
                    state: result.state,
                    samples: result.samples,
                    ...(result.cursor ? { cursor: result.cursor } : {}),
                    ...(result.ooms?.length
                      ? {
                          oom: RuntimeProfileOomSchema.strip().parse(
                            result.ooms.at(-1),
                          ),
                        }
                      : {}),
                  })
                : boundedClock || result.ooms === undefined
                  ? result
                  : {
                      ...result,
                      ooms: result.ooms.map(
                        ({ nanoRemainder: _nanos, ...oom }) => oom,
                      ),
                    };
              response
                .writeHead(200, {
                  "content-type": "application/json",
                  "cache-control": "no-store",
                })
                .end(JSON.stringify(payload));
            }
          } catch {
            if (!response.destroyed) response.writeHead(503).end();
          }
          return;
        }
        if (request.url === "/v1/tool-pack-actions") {
          const action = runtimeToolPackActionSchema.safeParse(json);
          if (!toolPacks) {
            response.writeHead(404).end();
            return;
          }
          if (!action.success) {
            response.writeHead(400).end();
            return;
          }
          try {
            const result = await withToolRequestDeadline(response, () =>
              toolPacks.execute(action.data),
            );
            if (response.destroyed) return;
            response
              .writeHead(200, {
                "content-type": "application/json",
                "cache-control": "no-store",
              })
              .end(JSON.stringify(result));
          } catch (error) {
            if (response.destroyed) return;
            response
              .writeHead(409, {
                "content-type": "application/json",
                "cache-control": "no-store",
              })
              .end(
                JSON.stringify({
                  error: runtimeFailure(
                    error,
                    "tool_pack",
                    action.data.requestId,
                  ),
                }),
              );
          }
          return;
        }
        if (request.url === "/v1/workload-facts") {
          const input = runtimeWorkloadRequestSchema.safeParse(json);
          if (!workloads || !input.success) {
            response.writeHead(400).end();
            return;
          }
          try {
            const result = await workloads.inspect(input.data);
            response
              .writeHead(200, {
                "content-type": "application/json",
                "cache-control": "no-store",
              })
              .end(JSON.stringify(result));
          } catch (error) {
            response
              .writeHead(409, {
                "cache-control": "no-store",
                "content-type": "application/json",
              })
              .end(
                JSON.stringify({
                  error: runtimeFailure(
                    error,
                    "workload_facts",
                    input.data.requestId,
                  ),
                }),
              );
          }
          return;
        }
        if (request.url === "/v1/storage-facts") {
          const facts = runtimeStorageRequestSchema.safeParse(json);
          if (!storage || !facts.success) {
            response.writeHead(400).end();
            return;
          }
          try {
            const result = await storage.inspect(facts.data);
            response
              .writeHead(200, {
                "content-type": "application/json",
                "cache-control": "no-store",
              })
              .end(JSON.stringify(result));
          } catch (error) {
            response
              .writeHead(409, {
                "cache-control": "no-store",
                "content-type": "application/json",
              })
              .end(
                JSON.stringify({
                  error: runtimeFailure(
                    error,
                    "storage_facts",
                    facts.data.requestId,
                  ),
                }),
              );
          }
          return;
        }
        const parsed = runtimeNetworkCommandSchema.safeParse(json);
        if (!parsed.success) {
          response.writeHead(400).end();
          return;
        }
        try {
          const result = runtimeNetworkResultSchema.parse(
            await worker.execute(parsed.data),
          );
          response
            .writeHead(200, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(JSON.stringify(result));
        } catch (error) {
          // Fixed, credential-free errors; command payloads and engine output are never logged or reflected.
          response
            .writeHead(409, {
              "cache-control": "no-store",
              "content-type": "application/json",
            })
            .end(
              JSON.stringify({
                error: runtimeFailure(
                  error,
                  "network_action",
                  parsed.data.commandId,
                  parsed.data.operationId,
                ),
              }),
            );
        }
      })().catch(() => {
        if (!response.headersSent) response.writeHead(500).end();
      });
    },
  );
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return consumerTunnel
    ? Object.assign(server, {
        closeConsumerTunnels: registerConsumerTunnel(
          server,
          token,
          consumerTunnel,
        ),
      })
    : server;
}

export async function listenRuntimeServer(
  server: https.Server,
  host: string,
  port: number,
): Promise<AddressInfo> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server.address() as AddressInfo;
}
