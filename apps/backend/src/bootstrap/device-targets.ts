import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { HostEnrollmentOriginSchema } from "@hitchlet/contracts/admin";
import type { DeviceSessionPorts } from "@hitchlet/device-session";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { z } from "zod";
import type { DeviceChannels } from "./device-channels.js";
import { bindDeviceControl } from "./device-control-session.js";

const TargetSchema = z
  .object({
    identity: z.uuid(),
    origin: HostEnrollmentOriginSchema,
    credential: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  })
  .strict();
type Target = z.infer<typeof TargetSchema>;

function bearer(credential: string, role: "controller" | "device"): Buffer {
  return Buffer.from(
    "Bearer " +
      createHmac("sha256", credential)
        .update("hitchlet/device-channel/" + role)
        .digest("base64url"),
  );
}

function dial(
  target: Target,
  path: string,
  signal: AbortSignal,
  onOpen: (socket: WebSocket) => void,
): Promise<void> {
  signal.throwIfAborted();
  const endpoint = new URL(path, target.origin);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const expected = bearer(target.credential, "device");
  const socket = new WebSocket(endpoint, {
    headers: {
      authorization: bearer(target.credential, "controller").toString(),
    },
    handshakeTimeout: 10_000,
    perMessageDeflate: false,
    maxPayload: path === "/v1/devices/connect" ? 16_384 : 1024 * 1024,
  });
  return new Promise((resolve, reject) => {
    const abort = () => socket.terminate();
    signal.addEventListener("abort", abort, { once: true });
    let authenticated = false;
    socket.once("upgrade", (res) => {
      const actual = Buffer.from(res.headers.authorization ?? "");
      authenticated =
        actual.length === expected.length && timingSafeEqual(actual, expected);
    });
    socket.on("error", reject);
    socket.once("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("Device connection closed"));
    });
    socket.once("open", () => {
      if (!authenticated || signal.aborted) {
        socket.terminate();
        reject(new Error("Device upgrade authentication failed"));
        return;
      }
      signal.removeEventListener("abort", abort);
      onOpen(socket);
      resolve();
    });
  });
}

function followTarget(
  app: FastifyInstance,
  target: Target,
  session: DeviceSessionPorts,
  channels: DeviceChannels,
) {
  const lifecycle = new AbortController();
  const digest = createHash("sha256").update(target.credential).digest("hex");
  let control: WebSocket | undefined;
  let timer: NodeJS.Timeout | undefined;
  let offline = false;
  function retry() {
    if (lifecycle.signal.aborted) return;
    if (!offline)
      app.log.warn(
        { identity: target.identity },
        "Device connection unavailable; retrying",
      );
    offline = true;
    timer = setTimeout(connect, 3_000);
    timer.unref();
  }
  function connect() {
    if (lifecycle.signal.aborted) return;
    void dial(target, "/v1/devices/connect", lifecycle.signal, (socket) => {
      control = socket;
      offline = false;
      socket.once("close", () => {
        control = undefined;
        retry();
      });
      bindDeviceControl(
        socket,
        digest,
        session,
        channels,
        () =>
          app.log.warn({ identity: target.identity }, "Device session failed"),
        {
          identity: target.identity,
          dialStream: (id, signal, accept) =>
            dial(target, "/v1/devices/streams/" + id, signal, accept),
        },
      );
    }).catch(retry);
  }
  connect();
  return () => {
    clearTimeout(timer);
    lifecycle.abort();
    control?.terminate();
  };
}

export function registerDeviceTargets(
  app: FastifyInstance,
  file: string,
  session: DeviceSessionPorts,
  channels: DeviceChannels,
) {
  const stop: Array<() => void> = [];
  app.addHook("onReady", async () => {
    const contents = await readFile(file, "utf8");
    let value: unknown;
    try {
      value = JSON.parse(contents);
    } catch {
      throw new Error("Invalid JSON in device targets file");
    }
    const parsed = z.array(TargetSchema).safeParse(value);
    if (!parsed.success)
      throw new Error(
        "Invalid device targets file: expected identity, origin and credential for each target",
      );
    if (
      new Set(parsed.data.map((target) => target.identity)).size !==
      parsed.data.length
    )
      throw new Error("Duplicate identity in device targets file");
    for (const target of parsed.data)
      stop.push(followTarget(app, target, session, channels));
  });
  app.addHook("preClose", async () => {
    for (const close of stop) close();
  });
}
