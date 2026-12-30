import { randomUUID } from "node:crypto";
import type { Duplex, Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { deviceSyncIntervalMs } from "@hitchlet/contracts/admin";
import type {
  DeviceServiceOpen,
  DeviceServiceReply,
} from "@hitchlet/contracts/internal";
import { createWebSocketStream, type WebSocket } from "ws";

export type DialDeviceStream = (
  id: string,
  signal: AbortSignal,
  accept: (socket: WebSocket) => void,
) => Promise<void>;

export type DeviceChannelEvent = {
  readonly event: "device.control";
  readonly enrollmentId: string;
  readonly connectionId: string;
  readonly direction: "controller_dialled" | "device_dialled";
} & (
  | {
      readonly phase: "connected";
      readonly state: "initial" | "reconnected" | "replacement";
    }
  | {
      readonly phase: "closed";
      readonly state:
        | "graceful"
        | "disconnected"
        | "replaced"
        | "protocol_closed";
      readonly closeCode: number;
      readonly elapsedMs: number;
    }
);

type Device = {
  readonly dialStream: DialDeviceStream | undefined;
  readonly enrollmentId: string;
  readonly credential: string;
  readonly control: WebSocket;
  readonly commands: ReadonlySet<string>;
  cleanupOnly: boolean;
  current: AbortController;
  closingForReplacement?: boolean;
  readonly requests: Map<string, Request>;
  readonly streams: Map<Duplex, boolean>;
  readonly services: Map<string, ServiceBinding>;
};

type Request = {
  open?: () => void;
  readonly cleanup: boolean;
  readonly service: ServiceBinding | undefined;
  readonly accept: (connection: Duplex) => void;
  readonly cancel: (error: unknown) => void;
};

type ServiceBinding = {
  readonly signal: AbortSignal;
  readonly stop: () => void;
  readonly serve: (stream: Duplex, signal: AbortSignal) => Promise<void>;
  readonly countResponseBytes: ((bytes: number) => void) | undefined;
};

type DeviceCommand = { readonly type: string; readonly id: string };

/** Owns the authenticated control sessions and their data streams. */
export class DeviceChannels {
  private readonly devices = new Map<string, Device>();
  private readonly draining = new Map<WebSocket, Device>();
  private readonly pending = new Map<string, Device>();
  private readonly disconnected = new Set<string>();

  constructor(private readonly report?: (event: DeviceChannelEvent) => void) {}

  public connect(
    enrollmentId: string,
    credential: string,
    control: WebSocket,
    commands: readonly string[],
    cleanupOnly: boolean,
    dialStream?: DialDeviceStream,
  ) {
    const previous = this.devices.get(enrollmentId);
    const reconnected = this.disconnected.delete(enrollmentId);
    const connectedAt = performance.now();
    const connection = {
      event: "device.control",
      enrollmentId,
      connectionId: randomUUID(),
      direction: dialStream ? "controller_dialled" : "device_dialled",
    } as const;
    const device: Device = {
      enrollmentId,
      credential,
      dialStream,
      control,
      commands: new Set(commands),
      cleanupOnly,
      current: new AbortController(),
      requests: new Map(),
      streams: new Map(),
      services: new Map(),
    };
    this.devices.set(enrollmentId, device);
    this.emit({
      ...connection,
      phase: "connected",
      state:
        previous && previous.control !== control
          ? "replacement"
          : reconnected
            ? "reconnected"
            : "initial",
    });
    if (previous && previous.control !== control) {
      this.draining.set(previous.control, previous);
      previous.current.abort();
      if (cleanupOnly) this.cleanupOnly(previous);
      else this.finishDrain(previous);
    }
    control.once("close", (code) => {
      if (this.devices.get(enrollmentId) === device) {
        this.devices.delete(enrollmentId);
        if (!device.cleanupOnly && this.report)
          this.disconnected.add(enrollmentId);
      }
      device.current.abort();
      this.draining.delete(control);
      const error = new Error("Device disconnected");
      for (const service of device.services.values()) service.stop();
      for (const request of device.requests.values()) request.cancel(error);
      for (const stream of device.streams.keys()) stream.destroy(error);
      const graceful = code === 1000 || code === 1001 || code === 1005;
      this.emit({
        ...connection,
        phase: "closed",
        state: graceful
          ? device.closingForReplacement && code === 1000
            ? "replaced"
            : "graceful"
          : code === 1006
            ? "disconnected"
            : "protocol_closed",
        closeCode: code,
        elapsedMs: Math.round(performance.now() - connectedAt),
      });
    });
  }

  private emit(event: DeviceChannelEvent): void {
    try {
      this.report?.(event);
    } catch {
      // Logging must not change the outcome of an authenticated operation.
    }
  }

  public isDraining(control: WebSocket): boolean {
    return this.draining.has(control);
  }

  private finishDrain(device: Device) {
    if (
      !device.requests.size &&
      !device.streams.size &&
      !device.services.size &&
      this.draining.has(device.control)
    ) {
      device.closingForReplacement = true;
      device.control.close(1000, "Device channel replaced");
    }
  }

  public update(
    enrollmentId: string,
    control: WebSocket,
    cleanupOnly: boolean,
  ) {
    const device = this.devices.get(enrollmentId);
    if (device?.control !== control || device.cleanupOnly === cleanupOnly)
      return;
    if (!cleanupOnly) {
      device.current = new AbortController();
      device.cleanupOnly = false;
      return;
    }
    for (const previous of this.draining.values()) {
      if (previous.enrollmentId === enrollmentId) this.cleanupOnly(previous);
    }
    this.cleanupOnly(device);
  }

  private cleanupOnly(device: Device) {
    device.cleanupOnly = true;
    device.current.abort();
    const error = new Error("Device retired");
    for (const service of device.services.values()) service.stop();
    for (const request of device.requests.values()) {
      if (!request.cleanup) request.cancel(error);
    }
    for (const [stream, cleanup] of device.streams) {
      if (!cleanup) stream.destroy(error);
    }
    this.finishDrain(device);
  }

  /** Long-lived listeners must never pin a draining session. */
  public currentSession(enrollmentId: string) {
    const device = this.devices.get(enrollmentId);
    if (
      device &&
      !device.cleanupOnly &&
      device.control.readyState === device.control.OPEN
    )
      return device.current.signal;
    return undefined;
  }

  public commandState(
    enrollmentId: string,
    commands: readonly string[],
    cleanup = false,
  ): "ready" | "offline" | "driver_unavailable" {
    const device = this.devices.get(enrollmentId);
    if (
      !device ||
      (device.cleanupOnly && !cleanup) ||
      device.control.readyState !== device.control.OPEN
    )
      return "offline";
    return commands.every((command) => device.commands.has(command))
      ? "ready"
      : "driver_unavailable";
  }

  public call<T>(
    enrollmentId: string,
    command: (id: string) => DeviceCommand,
    signal: AbortSignal,
    options: {
      request: object;
      maxBytes: number;
      decode: (value: unknown) => T;
      cleanup?: boolean;
    },
  ): Promise<T> {
    return this.openStream(
      enrollmentId,
      command,
      signal,
      async (stream) => {
        const request = Buffer.from(JSON.stringify(options.request));
        await new Promise<void>((resolve, reject) =>
          stream.write(request, (error) => (error ? reject(error) : resolve())),
        );
        return options.decode(await this.readJson(stream, options.maxBytes));
      },
      options.cleanup,
    );
  }

  /** Stage the operation's exact release before setup. Cached files survive a
   * reconnect or reboot. Older agents continue to use their configured origin. */
  public async stageAsset(
    enrollmentId: string,
    asset: { digest: string; bytes: number },
    source: () => Promise<Readable | undefined>,
    signal: AbortSignal,
  ) {
    if (!this.devices.get(enrollmentId)?.commands.has("device.asset")) return;
    await this.openStream(
      enrollmentId,
      (id) => ({ type: "device.asset", id }),
      signal,
      async (stream) => {
        const write = (data: Buffer) =>
          new Promise<void>((resolve, reject) =>
            stream.write(data, (error) => (error ? reject(error) : resolve())),
          );
        const replies = stream.iterator({ destroyOnReturn: false });
        const read = async () => {
          const reply = await replies.next();
          if (reply.done) throw new Error("Device asset stream closed");
          return String(reply.value);
        };
        await write(
          Buffer.from(
            JSON.stringify({ digest: asset.digest, bytes: asset.bytes }),
          ),
        );
        const status = await read();
        if (status === "cached") return;
        if (status !== "send") throw new Error("Invalid device asset response");
        const content = await source();
        if (!content) throw new Error("Device asset unavailable");
        let bytes = 0;
        for await (const data of content) {
          signal.throwIfAborted();
          bytes += data.length;
          if (bytes > asset.bytes) throw new Error("Device asset size changed");
          await write(data);
        }
        if (bytes !== asset.bytes || (await read()) !== "stored")
          throw new Error("Device asset was not stored");
      },
    );
  }

  private async readJson(stream: Duplex, maxBytes: number): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) throw new Error("Invalid device operation receipt");
      chunks.push(bytes);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  public async openStream<T>(
    enrollmentId: string,
    command: (id: string) => DeviceCommand,
    signal: AbortSignal,
    use: (stream: Duplex) => Promise<T>,
    cleanup = false,
    setupSignal = signal,
  ): Promise<T> {
    signal.throwIfAborted();
    setupSignal.throwIfAborted();
    const device = this.devices.get(enrollmentId);
    if (!device || device.control.readyState !== device.control.OPEN)
      throw new Error("Device channel is offline");
    if (device.cleanupOnly && !cleanup)
      throw new Error("Retired device is available for cleanup only");

    const id = randomUUID();
    const frame = command(id);
    if (!device.commands.has(frame.type))
      throw new Error("Device does not support " + frame.type);

    return this.useStream(
      device,
      id,
      signal,
      use,
      (request) => {
        device.control.send(JSON.stringify(frame), (error) => {
          if (error) request.cancel(error);
        });
      },
      cleanup,
      setupSignal,
    );
  }

  /** Binds a selected handler to one device session for the caller's operation. */
  public async withService<T>(
    enrollmentId: string,
    signal: AbortSignal,
    serve: ServiceBinding["serve"],
    use: (serviceId: string) => Promise<T>,
    countResponseBytes?: ServiceBinding["countResponseBytes"],
  ): Promise<T> {
    signal.throwIfAborted();
    const device = this.devices.get(enrollmentId);
    if (
      !device ||
      device.cleanupOnly ||
      device.control.readyState !== device.control.OPEN
    ) {
      throw new Error("Device unavailable for service access");
    }
    const id = randomUUID();
    const cancel = new AbortController();
    const lifetime = AbortSignal.any([signal, cancel.signal]);
    device.services.set(id, {
      signal: lifetime,
      stop: () => cancel.abort(),
      serve,
      countResponseBytes,
    });
    try {
      return await use(id);
    } finally {
      device.services.delete(id);
      cancel.abort();
      this.finishDrain(device);
    }
  }

  public openServiceStream(
    enrollmentId: string,
    control: WebSocket,
    { id, serviceId }: DeviceServiceOpen,
  ): void {
    const current = this.devices.get(enrollmentId);
    const device =
      current?.control === control ? current : this.draining.get(control);
    const service = device?.services.get(serviceId);
    const reply = (type: DeviceServiceReply["type"]) => {
      if (control.readyState === control.OPEN)
        control.send(JSON.stringify({ type, id } satisfies DeviceServiceReply));
    };
    if (device?.enrollmentId === enrollmentId && device.requests.has(id))
      return;
    if (
      !device ||
      device.enrollmentId !== enrollmentId ||
      device.cleanupOnly ||
      !service ||
      service.signal.aborted ||
      this.pending.has(id)
    ) {
      reply("service.rejected");
      return;
    }

    let paired = false;
    void this.useStream(
      device,
      id,
      service.signal,
      async (stream) => {
        paired = true;
        const disconnected = new AbortController();
        const abort = () => disconnected.abort();
        stream.once("close", abort);
        stream.once("end", abort);
        try {
          await service.serve(
            stream,
            AbortSignal.any([service.signal, disconnected.signal]),
          );
          if (!stream.destroyed && !stream.writableEnded) stream.end();
          await finished(stream, { readable: false, cleanup: true });
        } finally {
          stream.off("end", abort);
          stream.off("close", abort);
        }
      },
      (request) => {
        if (device.dialStream) {
          const open = request.open;
          delete request.open;
          open?.();
        } else reply("service.ready");
      },
      false,
      AbortSignal.timeout(deviceSyncIntervalMs),
      service,
    ).catch(() => {
      if (!paired) reply("service.rejected");
    });
  }

  private async useStream<T>(
    device: Device,
    id: string,
    signal: AbortSignal,
    use: (stream: Duplex) => Promise<T>,
    start: (request: Request) => void,
    cleanup: boolean,
    setupSignal: AbortSignal,
    service?: ServiceBinding,
  ): Promise<T> {
    const opening =
      setupSignal === signal ? signal : AbortSignal.any([signal, setupSignal]);
    opening.throwIfAborted();
    let stream: Duplex | undefined;
    let abort: (() => void) | undefined;
    let dial: AbortController | undefined;
    const clearRequest = () => {
      dial?.abort();
      if (this.pending.get(id) === device) this.pending.delete(id);
    };
    try {
      stream = await new Promise<Duplex>((resolve, reject) => {
        const cancel = (error: unknown) => {
          clearRequest();
          reject(error);
        };
        abort = () => cancel(opening.reason);
        opening.addEventListener("abort", abort, { once: true });
        const request: Request = {
          cleanup,
          service,
          accept(connection) {
            clearRequest();
            device.streams.set(connection, cleanup);
            resolve(connection);
          },
          cancel,
        };
        device.requests.set(id, request);
        if (device.dialStream) {
          const dialStream = device.dialStream;
          request.open = () => {
            const attempt = new AbortController();
            dial = attempt;
            void dialStream(id, attempt.signal, (socket) => {
              if (
                attempt.signal.aborted ||
                device.requests.get(id) !== request ||
                device.control.readyState !== device.control.OPEN
              ) {
                socket.terminate();
                cancel(new Error("Device disconnected"));
                return;
              }
              this.acceptStream(request, socket);
            }).catch(cancel);
          };
        } else this.pending.set(id, device);
        start(request);
      });
      if (abort) opening.removeEventListener("abort", abort);
      const relay = stream;
      const close = () => relay.destroy(new Error("Device connection closed"));
      signal.addEventListener("abort", close, { once: true });
      try {
        signal.throwIfAborted();
        return await use(relay);
      } finally {
        signal.removeEventListener("abort", close);
      }
    } finally {
      if (abort) opening.removeEventListener("abort", abort);
      clearRequest();
      device.requests.delete(id);
      if (stream) {
        device.streams.delete(stream);
        stream.destroy();
      }
      this.finishDrain(device);
    }
  }

  public accept(id: string, credential: string, socket: WebSocket): boolean {
    const device = this.pending.get(id);
    const request = device?.requests.get(id);
    if (
      !device ||
      device.credential !== credential ||
      device.control.readyState !== device.control.OPEN ||
      !request
    )
      return false;
    this.acceptStream(request, socket);
    return true;
  }

  public openDeviceStream(
    enrollmentId: string,
    control: WebSocket,
    id: string,
  ) {
    const current = this.devices.get(enrollmentId);
    const device =
      current?.control === control ? current : this.draining.get(control);
    if (device?.enrollmentId !== enrollmentId) return;
    const request = device.requests.get(id);
    const open = request?.open;
    if (request && open) {
      delete request.open;
      open();
    }
  }

  private acceptStream(request: Request, socket: WebSocket) {
    const stream = createWebSocketStream(socket, { highWaterMark: 64 * 1024 });
    if (request.service) {
      const write = stream._write.bind(stream);
      const countResponseBytes = request.service.countResponseBytes;
      stream._write = (chunk: Buffer, encoding, done) => {
        const maxFrame = 64 * 1024;
        if (chunk.length <= maxFrame) {
          if (!countResponseBytes) return write(chunk, encoding, done);
          return write(chunk, encoding, (error) => {
            if (!error) countResponseBytes(chunk.length);
            done(error);
          });
        }
        let offset = 0;
        let frameBytes = 0;
        const next = (error?: Error | null) => {
          if (!error && frameBytes) countResponseBytes?.(frameBytes);
          if (error || offset === chunk.length) {
            done(error);
            return;
          }
          const frame = chunk.subarray(offset, offset + maxFrame);
          frameBytes = frame.length;
          offset += frameBytes;
          write(frame, encoding, next);
        };
        next();
      };
      socket.prependOnceListener("close", (code) => {
        if (code !== 1000 && code !== 1005)
          stream.destroy(new Error("Device service stream disconnected"));
      });
    }
    stream.on("error", () => {
      // Requests and relays observe the stream error through their own readers.
    });
    request.accept(stream);
  }
}
