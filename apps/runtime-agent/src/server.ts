import {
  registerConsumerTunnel,
  type ConsumerTunnel,
} from "./consumer-tunnel.js";
import type { RuntimeStorageFacts } from "./storage.js";
import type { RuntimeWorkloadFacts } from "./workloads.js";
import type { RuntimeToolPacks } from "./tool-packs.js";
import { RuntimeSystemProfileRequestSchema } from "@hitchlet/contracts/lease-monitoring";
import https from "node:https";
import {
  runtimeStorageRequestSchema,
  RuntimeDockerCheckoutRequestSchema,
  RuntimeDockerCheckoutMaintenanceRequestSchema,
  RuntimeDockerCheckoutMaintenanceResultSchema,
  RuntimeDockerCheckoutResultSchema,
  runtimeEngineWorkspaceRequestSchema,
  runtimeEngineWorkspaceResultSchema,
  runtimeNetworkCommandSchema,
  runtimeNetworkResultSchema,
  runtimeWorkloadRequestSchema,
  runtimeToolPackActionSchema,
} from "@hitchlet/contracts/internal";
import {
  createRuntimeHttpsServer,
  loadRuntimeServerCredentials,
  requestHasBearerToken,
  type ServerConfig,
} from "./http-transport.js";
import { SystemProfileLocationError } from "./engine.js";
import type { NetworkWorker } from "./worker.js";
import { runtimeFailure } from "./diagnostic.js";
import { withToolRequestLifetime } from "./command-exec.js";

export { listenRuntimeServer, type ServerConfig } from "./http-transport.js";

export async function createRuntimeServer(
  config: ServerConfig,
  worker: NetworkWorker,
  storage?: RuntimeStorageFacts,
  workloads?: RuntimeWorkloadFacts,
  toolPacks?: Pick<RuntimeToolPacks, "execute"> &
    Partial<Pick<RuntimeToolPacks, "sampleSystem">>,
  consumerTunnel?: ConsumerTunnel,
): Promise<https.Server & { closeConsumerTunnels?: () => void }> {
  const credentials = await loadRuntimeServerCredentials(config);
  const token = credentials.token;
  const server = createRuntimeHttpsServer(credentials, (request, response) => {
    void (async () => {
      if (
        request.method !== "POST" ||
        (request.url !== "/v1/network-actions" &&
          request.url !== "/v1/storage-facts" &&
          request.url !== "/v1/engine-workspaces" &&
          request.url !== "/v1/docker-checkout" &&
          request.url !== "/v1/docker-checkout-maintenance" &&
          request.url !== "/v1/workload-facts" &&
          request.url !== "/v1/tool-pack-actions" &&
          request.url !== "/v1/system-profile")
      ) {
        response.writeHead(404).end();
        return;
      }
      if (!requestHasBearerToken(request, token)) {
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
          const value = await withToolRequestLifetime(response, () =>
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
          const result = await withToolRequestLifetime(response, () =>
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
      if (request.url === "/v1/docker-checkout-maintenance") {
        const parsed =
          RuntimeDockerCheckoutMaintenanceRequestSchema.safeParse(json);
        if (!storage || !parsed.success) {
          response.writeHead(400).end();
          return;
        }
        try {
          const result = RuntimeDockerCheckoutMaintenanceResultSchema.parse(
            await storage.checkoutMaintenance(parsed.data),
          );
          response
            .writeHead(200, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(JSON.stringify(result));
        } catch (error) {
          response
            .writeHead(409, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(
              JSON.stringify({
                error: runtimeFailure(
                  error,
                  "storage_facts",
                  parsed.data.requestId,
                ),
              }),
            );
        }
        return;
      }
      if (request.url === "/v1/docker-checkout") {
        const parsed = RuntimeDockerCheckoutRequestSchema.safeParse(json);
        if (!storage || !parsed.success) {
          response.writeHead(400).end();
          return;
        }
        try {
          const result = RuntimeDockerCheckoutResultSchema.parse(
            await storage.checkoutWorkspace(parsed.data),
          );
          response
            .writeHead(200, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(JSON.stringify(result));
        } catch (error) {
          response
            .writeHead(409, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(
              JSON.stringify({
                error: runtimeFailure(
                  error,
                  "storage_facts",
                  parsed.data.requestId,
                ),
              }),
            );
        }
        return;
      }
      if (request.url === "/v1/engine-workspaces") {
        const parsed = runtimeEngineWorkspaceRequestSchema.safeParse(json);
        if (!storage || !parsed.success) {
          response.writeHead(400).end();
          return;
        }
        try {
          const result = runtimeEngineWorkspaceResultSchema.parse(
            await storage.engineWorkspace(parsed.data),
          );
          response
            .writeHead(200, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(JSON.stringify(result));
        } catch (error) {
          response
            .writeHead(409, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(
              JSON.stringify({
                error: runtimeFailure(
                  error,
                  "storage_facts",
                  parsed.data.requestId,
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
  });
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
