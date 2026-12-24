import { request } from "node:https";
import type { Duplex } from "node:stream";
import {
  DockerConsumerTunnelSchema,
  type DockerConsumerTunnel,
  type LeaseDesktopProtocol,
} from "@hitchlet/contracts/internal";
import type { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import type { z } from "zod";
import type { SecretStore } from "@hitchlet/identity/secrets";
import { credentialLoader } from "../providers/runtime/runtime-credentials.js";
import { readBytes } from "./network.js";

/**
 * Verifies the protocol banner on an already established consumer tunnel.
 * @param socket - Connected tenant stream.
 * @param protocol - Service protocol expected on the stream.
 * @param signal - Cancellation of the native probe.
 */
export async function verifyConsumerTunnelBanner(
  socket: Duplex,
  protocol: LeaseDesktopProtocol,
  signal: AbortSignal,
): Promise<void> {
  const prefix = protocol === "ssh" ? "SSH-" : "RFB ";
  const banner = await readBytes(socket, prefix.length, signal);
  if (banner.toString("ascii") !== prefix)
    throw new Error("Protocol did not respond");
}

export async function dialConsumerTunnel(
  profile: z.infer<typeof NodeRuntimeConfigSchema>,
  secrets: Pick<SecretStore, "get">,
  input: DockerConsumerTunnel,
  signal: AbortSignal,
): Promise<Duplex> {
  const credentials = await credentialLoader(profile, secrets)();
  const url = new URL(profile.runtimeAgent.baseUrl);
  return new Promise((resolve, reject) => {
    const connection = request(url, {
      method: "CONNECT",
      path: "/v1/consumer-tunnel",
      headers: {
        authorization: "Bearer " + credentials.token,
        "x-hitchlet-target": Buffer.from(
          JSON.stringify(DockerConsumerTunnelSchema.parse(input)),
        ).toString("base64url"),
      },
      signal,
      ca: credentials.ca,
      cert: credentials.cert,
      key: credentials.key,
      agent: false,
    });
    connection.once("error", reject);
    connection.once("connect", (result, socket, head) => {
      if (result.statusCode !== 200) {
        socket.destroy();
        reject(new Error("Consumer tunnel could not reach the container"));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    connection.end();
  });
}
