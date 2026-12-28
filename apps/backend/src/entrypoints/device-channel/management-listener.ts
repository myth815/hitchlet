import { createServer } from "node:https";
import { isIP } from "node:net";
import { type TLSSocket } from "node:tls";
import type { FastifyInstance } from "fastify";
import { WebSocketServer } from "ws";
import { z } from "zod";
import type { DeviceSessionPorts } from "@hitchlet/device-session";
import { DeviceCertificateRequestSchema } from "@hitchlet/contracts/internal";
import {
  deviceKeyBinding,
  managedDeviceHash,
  type DeviceAuthority,
} from "./authority.js";
import type { DeviceChannels } from "./channels.js";
import { bindDeviceControl } from "./control.js";

/** Device-only TLS listener in the same Controller. It never serves the GUI or API. */
export function registerManagementListener(
  app: FastifyInstance,
  options: {
    origin: string;
    host: string;
    authority: () => Promise<DeviceAuthority>;
    session: DeviceSessionPorts;
    channels: DeviceChannels;
    allowEnrollment: (identity: string, binding: string) => Promise<boolean>;
    allowFirstEnrollment: (identity: string) => boolean;
    connected: (identity: string) => void | (() => void);
  },
): void {
  const origin = new URL(options.origin);
  const hostname = origin.hostname.replace(/^\[|\]$/g, "");
  const streams = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
  });
  let renewal: NodeJS.Timeout | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  app.post("/join/device/enroll", async (request, reply) => {
    const input = DeviceCertificateRequestSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send();
    const issuer = await options.authority();
    const material = await issuer.device(input.data).catch(() => undefined);
    if (!material) return reply.code(400).send();
    const binding = managedDeviceHash(deviceKeyBinding(material.certificate));
    if (!(await options.allowEnrollment(input.data.identity, binding)))
      return reply.code(403).send();
    return reply
      .header("Cache-Control", "no-store")
      .send({ ...material, managementOrigin: origin.origin });
  });
  app.addHook("onReady", async () => {
    const issuer = await options.authority();
    const tls = await issuer.controller(hostname);
    server = createServer(
      { ...tls, requestCert: true, rejectUnauthorized: true },
      (_request, reply) => {
        reply.writeHead(404).end();
      },
    );
    // Change the default context for subsequent handshakes only. A running
    // management or data socket keeps its existing TLS session.
    const refresh = (delay: number) => {
      renewal = setTimeout(
        async () => {
          try {
            const current = await options.authority();
            const next = await current.controller(hostname);
            if (!server) return;
            server.setSecureContext(next);
            refresh(current.refreshAfter(hostname));
          } catch {
            app.log.warn("Controller renewal deferred");
            if (server) refresh(60_000);
          }
        },
        Math.min(delay, 2_147_483_647),
      );
      renewal.unref();
    };
    refresh(issuer.refreshAfter(hostname));
    server.on("upgrade", (request, socket, head) => {
      const peer = request.socket as TLSSocket;
      const certificate = peer.getPeerX509Certificate();
      const identity = certificate?.subject.replace(/^CN=/, "");
      if (
        !peer.authorized ||
        !certificate ||
        !identity ||
        !z.uuid().safeParse(identity).success
      ) {
        socket.destroy();
        return;
      }
      const hash = managedDeviceHash(deviceKeyBinding(certificate));
      const path = request.url;
      const stream = path?.match(
        /^\/v1\/devices\/streams\/([a-f0-9-]+)$/u,
      )?.[1];
      if (path !== "/v1/devices/connect" && !stream) {
        socket.destroy();
        return;
      }
      streams.handleUpgrade(request, socket, head, (ws) => {
        if (stream) {
          if (!options.channels.accept(stream, hash, ws)) ws.close(1008);
          return;
        }
        bindDeviceControl(
          ws,
          hash,
          options.session,
          options.channels,
          () => app.log.warn("Device channel failed"),
          {
            expectedIdentity: identity,
            allowFirstEnrollment: options.allowFirstEnrollment,
            connected: options.connected,
            trustState: (id, state) => {
              void options
                .authority()
                .then((issuer) =>
                  issuer.renew(
                    options.channels,
                    id,
                    certificate,
                    state,
                    undefined,
                    origin.origin,
                  ),
                )
                .catch(() => app.log.warn("Device renewal deferred"));
            },
          },
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(
        Number(origin.port || 443),
        isIP(hostname) && (hostname === "127.0.0.1" || hostname === "::1")
          ? hostname
          : options.host,
        resolve,
      );
    });
  });
  app.addHook("preClose", async () => {
    clearTimeout(renewal);
    for (const ws of streams.clients) ws.terminate();
    streams.close();
    if (server?.listening)
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });
}
