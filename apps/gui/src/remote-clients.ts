import type { RemoteProtocol, RemoteSession } from "@hitchlet/sdk";
import type { UserInteraction } from "@devolutions/iron-remote-desktop";

interface ConnectOptions {
  host: HTMLElement;
  url: string;
  session: RemoteSession;
  signal: AbortSignal;
  connected: () => void;
  closed: (failed: boolean) => void;
}

export function connectRemote(
  protocol: RemoteProtocol,
  options: ConnectOptions,
): Promise<void> {
  if (protocol === "ssh") return connectSsh(options);
  if (protocol === "vnc") return connectVnc(options);
  return connectRdp(options);
}

async function connectSsh({
  host,
  url,
  signal,
  connected,
  closed,
}: ConnectOptions) {
  const [{ Terminal }, { FitAddon }] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/xterm/css/xterm.css"),
  ]);
  signal.throwIfAborted();
  const terminal = new Terminal({
    cursorBlink: true,
    fontSize: 14,
    scrollback: 4000,
    theme: { background: "#11181b", foreground: "#e5eeee" },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);
  fit.fit();
  const observer = new ResizeObserver(() => fit.fit());
  observer.observe(host);
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch (error) {
    observer.disconnect();
    terminal.dispose();
    throw error;
  }
  socket.binaryType = "arraybuffer";
  const dimensions = () => ({
    cols: Math.max(2, Math.min(500, terminal.cols)),
    rows: Math.max(2, Math.min(300, terminal.rows)),
  });
  let ready = false;
  socket.addEventListener(
    "open",
    () => {
      socket.send(JSON.stringify(dimensions()));
    },
    { once: true },
  );
  socket.addEventListener("message", ({ data }) => {
    if (signal.aborted) return;
    if (data instanceof ArrayBuffer) terminal.write(new Uint8Array(data));
    else if (data === "ready") {
      ready = true;
      socket.send(JSON.stringify(dimensions()));
      connected();
      terminal.focus();
    }
  });
  const input = terminal.onData((data) => {
    if (ready && socket.readyState === WebSocket.OPEN)
      socket.send(new TextEncoder().encode(data));
  });
  const resize = terminal.onResize(() => {
    if (ready && socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify(dimensions()));
  });
  const dispose = () => {
    observer.disconnect();
    input.dispose();
    resize.dispose();
    terminal.dispose();
  };
  socket.addEventListener(
    "close",
    (event) => {
      signal.removeEventListener("abort", cancel);
      dispose();
      if (!signal.aborted) closed(!ready || event.code !== 1000);
    },
    { once: true },
  );
  const cancel = () => socket.close();
  signal.addEventListener("abort", cancel, { once: true });
}

async function connectVnc({
  host,
  url,
  session,
  signal,
  connected,
  closed,
}: ConnectOptions) {
  const { default: RFB } = await import("@novnc/novnc");
  signal.throwIfAborted();
  if (!session.desktop) throw new Error("Missing VNC configuration");
  const rfb = new RFB(host, url, { credentials: session.desktop });
  rfb.scaleViewport = true;
  const fitRemote = () => {
    const visible = host.clientWidth > 0 && host.clientHeight > 0;
    if (rfb.resizeSession !== visible) rfb.resizeSession = visible;
  };
  const resize = new ResizeObserver(fitRemote);
  const dispose = () => {
    resize.disconnect();
    rfb.disconnect();
  };
  signal.addEventListener("abort", dispose, { once: true });
  rfb.addEventListener("connect", () => {
    if (signal.aborted) return;
    resize.observe(host);
    fitRemote();
    rfb.focus();
    connected();
  });
  rfb.addEventListener(
    "disconnect",
    (event) => {
      resize.disconnect();
      signal.removeEventListener("abort", dispose);
      if (!signal.aborted)
        closed(!(event as CustomEvent<{ clean: boolean }>).detail.clean);
    },
    { once: true },
  );
}

let rdpModule:
  | Promise<typeof import("@devolutions/iron-remote-desktop-rdp")>
  | undefined;

async function connectRdp({
  host,
  url,
  session,
  signal,
  connected,
  closed,
}: ConnectOptions) {
  if (!session.destination || !session.desktop)
    throw new Error("Missing RDP configuration");
  rdpModule ??= import("@devolutions/iron-remote-desktop-rdp")
    .then(async (rdp) => {
      await rdp.init("off");
      return rdp;
    })
    .catch((error) => {
      rdpModule = undefined;
      throw error;
    });
  const [rdp] = await Promise.all([
    rdpModule,
    import("@devolutions/iron-remote-desktop"),
  ]);
  signal.throwIfAborted();
  const element = document.createElement(
    "iron-remote-desktop",
  ) as HTMLElement & { module: typeof rdp.Backend };
  element.module = rdp.Backend;
  element.setAttribute("scale", "fit");
  let ui: UserInteraction | undefined;
  const syncVisibility = () => {
    ui?.setVisibility(host.getClientRects().length > 0);
  };
  const visibility = new ResizeObserver(syncVisibility);
  let removed = false;
  let shut: UserInteraction | undefined;
  const dispose = () => {
    visibility.disconnect();
    try {
      if (ui && shut !== ui) {
        shut = ui;
        ui.shutdown();
      }
    } finally {
      if (!removed) {
        removed = true;
        element.remove();
      }
    }
  };
  signal.addEventListener("abort", dispose, { once: true });
  try {
    ui = await new Promise<UserInteraction>((resolve, reject) => {
      const pending = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const fail = () => reject(new Error("RDP client unavailable"));
      pending.addEventListener("abort", fail, { once: true });
      element.addEventListener(
        "ready",
        (event) => {
          pending.removeEventListener("abort", fail);
          resolve(
            (event as CustomEvent<{ irgUserInteraction: UserInteraction }>)
              .detail.irgUserInteraction,
          );
        },
        { once: true },
      );
      host.appendChild(element);
    });
    signal.throwIfAborted();
    const width = Math.max(640, Math.min(1920, host.clientWidth || 1280));
    const height = Math.max(480, Math.min(1080, host.clientHeight || 720));
    const { username, password } = session.desktop;
    const credentials = rdp.credentialsCallback(() => ({ username, password }));
    const config = ui
      .configBuilder()
      .withDestination(session.destination)
      .withProxyAddress(url)
      .withAuthToken(session.id)
      .withExtension(credentials)
      .withExtension(rdp.colorDepth(32))
      .withDesktopSize({
        width: width - (width % 4),
        height: height - (height % 4),
      })
      .build();
    const connection = await ui.connect(config);
    signal.throwIfAborted();
    visibility.observe(host);
    syncVisibility();
    if (!signal.aborted) connected();
    await connection.run();
    if (!signal.aborted) closed(false);
  } finally {
    signal.removeEventListener("abort", dispose);
    dispose();
  }
}
