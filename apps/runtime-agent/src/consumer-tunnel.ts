import { connect, isIP } from "node:net";
import { once } from "node:events";
import type { Server } from "node:https";
import type { Duplex } from "node:stream";
import { z } from "zod";
import {
  DockerConsumerTunnelSchema,
  leaseRemotePorts,
} from "@hitchlet/contracts/internal";
import { equalSecret } from "./canonical.js";
import type { LocalEngine } from "./engine.js";

const containerSchema = z.object({
  id: z.string(),
  running: z.boolean(),
  labels: z.record(z.string(), z.string()),
  networks: z.record(z.string(), z.object({ IPAddress: z.string() })),
});

export type ConsumerTunnel = {
  installationId: string;
  runtimeIdentityId: string;
  nativeEngineId: string;
  engine: Pick<LocalEngine, "consumerContainer">;
};

export function registerConsumerTunnel(
  server: Server,
  token: string,
  runtime: ConsumerTunnel,
) {
  const active = new Set<Duplex>();
  server.on("close", () => {
    for (const socket of active) socket.destroy();
  });
  server.on("connect", (request, socket, head) => {
    active.add(socket);
    socket.once("close", () => active.delete(socket));
    socket.on("error", () => socket.destroy());
    const fail = () =>
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    void (async () => {
      if (
        request.url !== "/v1/consumer-tunnel" ||
        !equalSecret(request.headers.authorization ?? "", "Bearer " + token)
      )
        return fail();
      const header = request.headers["x-hitchlet-target"];
      if (typeof header !== "string" || header.length > 4096) return fail();
      const target = DockerConsumerTunnelSchema.parse(
        JSON.parse(Buffer.from(header, "base64url").toString("utf8")),
      );
      if (
        runtime.installationId !== target.installationId ||
        runtime.runtimeIdentityId !== target.runtimeIdentityId ||
        runtime.nativeEngineId !== target.engineId ||
        target.expiresAtMs <= Date.now()
      )
        return fail();
      const found = containerSchema.parse(
        await runtime.engine.consumerContainer(target.containerId),
      );
      const labels = found.labels;
      if (
        !found.running ||
        found.id !== target.containerId ||
        labels["io.hitchlet.purpose"] !== "tenant" ||
        labels["io.hitchlet.installation"] !== target.installationId ||
        labels["io.hitchlet.runtime"] !== target.runtimeIdentityId ||
        labels["io.hitchlet.allocation"] !== target.allocationId ||
        labels["io.hitchlet.operation"] !== target.operationId ||
        labels["io.hitchlet.contract"] !== target.contractHash ||
        labels["io.hitchlet.generation"] !== String(target.generation)
      )
        return fail();
      const endpoints = Object.values(found.networks)
        .map((endpoint) => endpoint.IPAddress)
        .filter((ip) => isIP(ip) === 4);
      const host = endpoints.length === 1 ? endpoints[0] : undefined;
      if (!host || target.expiresAtMs <= Date.now() || socket.destroyed)
        return fail();
      const upstream = connect(leaseRemotePorts[target.protocol], host);
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => socket.destroy());
      upstream.on("error", () => upstream.destroy());
      await once(upstream, "connect", {
        signal: AbortSignal.timeout(5_000),
      }).catch((error) => {
        upstream.destroy();
        throw error;
      });
      if (socket.destroyed || target.expiresAtMs <= Date.now()) {
        upstream.destroy();
        return fail();
      }
      // The Controller monitors the current lease after the tunnel is established.
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    })().catch(fail);
  });
  return () => {
    for (const socket of active) socket.destroy();
  };
}
