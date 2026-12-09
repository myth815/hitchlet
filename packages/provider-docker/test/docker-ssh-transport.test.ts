import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createConnection, type AddressInfo, type Socket } from "node:net";
import { once } from "node:events";
import { SshDockerTransport } from "@hitchlet/provider-docker";
import { expect, test } from "vitest";

test("direct Docker transport preserves native paths, archive bytes, streamed responses and status", async () => {
  const archive: Buffer = Buffer.from([0, 1, 128, 255]);
  const server = createServer(
    (request: IncomingMessage, response: ServerResponse): void => {
      if (
        request.method !== "PUT" ||
        request.url !== "/containers/abc/archive?path=%2Ftmp"
      ) {
        response.writeHead(404).end();
        return;
      }
      const incoming: Buffer[] = [];
      request.on("data", (chunk: Buffer): void => {
        incoming.push(chunk);
      });
      request.on("end", (): void => {
        response.writeHead(200, { "Content-Type": "application/x-tar" });
        response.write(incoming[0]);
        response.end();
      });
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port: number = (server.address() as AddressInfo).port;
  const transport: SshDockerTransport = new SshDockerTransport(
    async (use): Promise<void> => {
      const socket: Socket = createConnection({ host: "127.0.0.1", port });
      try {
        await once(socket, "connect");
        await use(socket);
      } finally {
        socket.destroy();
      }
    },
  );
  try {
    const result: Response = await transport.send({
      method: "PUT",
      path: "containers/abc/archive?path=%2Ftmp",
      headers: { "content-type": "application/x-tar" },
      body: archive,
      timeoutMs: 1_000,
    });
    expect(result.status).toBe(200);
    expect(Buffer.from(await result.arrayBuffer())).toEqual(archive);
    const missing: Response = await transport.send({
      method: "GET",
      path: "containers/missing/json",
      timeoutMs: 1_000,
    });
    expect(missing.status).toBe(404);
    await missing.arrayBuffer();
  } finally {
    server.close();
  }
});

test("cancels the connection attempt when the deadline expires before a channel opens", async () => {
  let closed: boolean = false;
  const transport: SshDockerTransport = new SshDockerTransport(
    (_use, signal: AbortSignal): Promise<void> =>
      new Promise<void>((resolve): void => {
        signal.addEventListener(
          "abort",
          (): void => {
            closed = true;
            resolve();
          },
          { once: true },
        );
      }),
  );
  await expect(
    transport.send({ method: "GET", path: "info", timeoutMs: 15 }),
  ).rejects.toMatchObject({
    name: "TimeoutError",
  });
  expect(closed).toBe(true);
});
