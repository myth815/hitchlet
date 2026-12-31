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

test("exec private input is separate from the HTTP request and daemon output", async () => {
  const server = createServer();
  const secret = Buffer.from("one-use-test\n");
  let body = "",
    line = "";
  server.on("upgrade", (req, socket, head) => {
    body = head.toString();
    socket.once("data", (bytes) => {
      line = bytes.toString();
      socket.end("ignored output");
    });
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: tcp\r\nConnection: Upgrade\r\n\r\n",
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const transport = new SshDockerTransport(async (use) => {
      const socket = createConnection({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
      });
      try {
        await use(socket);
      } finally {
        socket.destroy();
      }
    });
    const result = await transport.send({
      method: "POST",
      path: "exec/test/start",
      body: "{}",
      execInput: secret,
      timeoutMs: 2000,
    });
    expect(body).not.toContain("one-use-test");
    expect(line).toBe(secret.toString());
    expect(await result.text()).toBe("");
  } finally {
    server.close();
  }
});
