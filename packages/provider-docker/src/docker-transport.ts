import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { Readable, type Duplex } from "node:stream";

/** One native Docker HTTP request, independent of the management connection. */
export type DockerEngineRequest = Readonly<{
  /** HTTP method issued to the daemon. */
  readonly method: string;
  /** Engine API path relative to the API root. */
  readonly path: string;
  /** Request headers for JSON, archive, or progress streams. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional bytes or text to send to Docker. */
  readonly body?: Uint8Array | string;
  /** Private input written only after a successful Docker exec upgrade. */
  readonly execInput?: Uint8Array;
}> &
  /** An isolated transport attempt has a bounded lifetime. */
  (| { readonly timeoutMs: number; readonly signal?: never }
    /** A durable operation can own and renew its own lifetime. */
    | { readonly timeoutMs?: never; readonly signal: AbortSignal }
  );

/** Transport for one authenticated Docker daemon. */
export interface DockerEngineTransport {
  /**
   * Sends an Engine request and exposes its streamed response.
   * @param input - Native Docker HTTP request.
   * @returns The daemon's status, headers and body.
   */
  send(input: DockerEngineRequest): Promise<Response>;
}

/** Runs one HTTP connection over a pinned, privileged SSH channel to Docker's local socket. */
export type DockerSocketChannel = (
  use: (stream: Duplex) => Promise<void>,
  signal: AbortSignal,
) => Promise<void>;

/** Reuses Node's HTTP parser for the Docker socket, including chunked and binary responses. */
export class DockerSocketTransport implements DockerEngineTransport {
  /**
   * Binds the socket channel factory for a single host enrollment.
   * @param open - Factory that waits for the returned callback before closing the connection.
   */
  public constructor(private readonly open: DockerSocketChannel) {}

  /** @inheritdoc */
  public send(input: DockerEngineRequest): Promise<Response> {
    return new Promise<Response>((resolve, reject): void => {
      const signal: AbortSignal =
        input.signal ?? AbortSignal.timeout(input.timeoutMs);
      signal.throwIfAborted();
      const abort = (): void => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void this.open(
        (stream: Duplex): Promise<void> =>
          this.exchange(stream, input, signal, resolve),
        signal,
      )
        .catch(reject)
        .finally((): void => signal.removeEventListener("abort", abort));
    });
  }

  /**
   * Sends one HTTP request through the pinned channel.
   * @param stream - Connected binary channel for the Docker socket.
   * @param input - Native operation and request body.
   * @param signal - Shared request deadline.
   * @param receive - Presents the response while the channel remains open.
   * @returns Completion of the response stream.
   */
  private async exchange(
    stream: Duplex,
    input: DockerEngineRequest,
    signal: AbortSignal,
    receive: (response: Response) => void,
  ): Promise<void> {
    signal.throwIfAborted();
    const headers: Record<string, string> = {
      ...input.headers,
      ...(input.execInput
        ? { connection: "Upgrade", upgrade: "tcp" }
        : { connection: "close" }),
    };
    if (input.body !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(input.body));
    }
    await new Promise<void>((finish, fail): void => {
      const httpRequest: ClientRequest = request({
        hostname: "localhost",
        method: input.method,
        path: "/" + input.path.replace(/^\//, ""),
        headers,
        signal,
        createConnection: (): Duplex => stream,
      });
      if (input.execInput) {
        const bytes = input.execInput;
        httpRequest.once(
          "upgrade",
          (incoming: IncomingMessage, socket: Duplex): void => {
            if (
              incoming.statusCode !== 101 ||
              incoming.headers.upgrade?.toLowerCase() !== "tcp"
            ) {
              socket.destroy();
              fail(new Error("Docker exec refused private input"));
              return;
            }
            // The command reads one line. Do not half-close shared SSH channels.
            // Drop all output and verify completion separately through exec inspect.
            const cancel = (): void => {
              socket.destroy(new Error("Docker exec interrupted"));
            };
            signal.addEventListener("abort", cancel, { once: true });
            socket.once("error", fail);
            socket.once("close", () =>
              signal.removeEventListener("abort", cancel),
            );
            socket.once("end", () => {
              signal.removeEventListener("abort", cancel);
              receive(new Response(null, { status: 204 }));
              finish();
            });
            socket.once("close", () =>
              fail(new Error("Docker exec channel closed")),
            );
            if (signal.aborted) cancel();
            else {
              socket.write(bytes);
              socket.resume();
            }
          },
        );
      }
      httpRequest.once("response", (incoming: IncomingMessage): void => {
        try {
          incoming.once("end", finish);
          incoming.once("close", finish);
          incoming.once("error", fail);
          receive(this.response(input.method, incoming));
        } catch (error) {
          incoming.destroy();
          fail(error);
        }
      });
      httpRequest.once("error", fail);
      httpRequest.end(input.body);
    });
  }

  /**
   * Converts Node HTTP output without buffering native archives or pull progress.
   * @param method - The original HTTP method.
   * @param incoming - Docker daemon's parsed HTTP response.
   * @returns Response consumable by the common provider.
   */
  private response(method: string, incoming: IncomingMessage): Response {
    const status: number = incoming.statusCode ?? 502;
    const headers: Headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value !== undefined) headers.set(name, String(value));
    }
    if (method === "HEAD" || [204, 205, 304].includes(status)) {
      incoming.resume();
      return new Response(null, { status, headers });
    }
    const body: ReadableStream<Uint8Array> = Readable.toWeb(
      incoming,
    ) as ReadableStream<Uint8Array>;
    return new Response(body, { status, headers });
  }
}

/** Direct Docker connection over an authenticated SSH stream. */
export class SshDockerTransport extends DockerSocketTransport {}
export type DockerSshChannel = DockerSocketChannel;
