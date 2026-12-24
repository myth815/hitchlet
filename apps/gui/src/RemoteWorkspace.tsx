import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type {
  DesktopPack,
  RemoteClient,
  RemoteProtocol,
  RemoteTarget,
} from "@hitchlet/sdk";
import {
  RemoteSessionTabsContext,
  type RemoteSessionTab,
} from "./remote-session-tabs.js";
import type { RemoteAutoConnect } from "./workspace-route.js";
import {
  desktopPackLabels,
  RemoteSessionLabel,
  remoteProtocolLabels,
} from "./RemoteSessionLabel.js";
import { dateLabel } from "./format.js";
import "./remote-workspace.css";

const key = (item: RemoteTarget) => item.kind + ":" + item.id;

interface Connection extends Omit<RemoteSessionTab, "status"> {
  destination: RemoteTarget;
  screen: HTMLDivElement;
  abort: AbortController;
  status: RemoteSessionTab["status"] | "failed" | "closed";
}

export function RemoteWorkspace({
  client,
  visible,
  initialTarget,
  initialProtocol,
  initialDesktop = null,
  autoConnect,
  onNewShortcutConsumed,
  children,
}: {
  client: RemoteClient;
  visible: boolean;
  initialTarget: string | null;
  initialProtocol: string | null;
  initialDesktop?: DesktopPack | null;
  autoConnect: RemoteAutoConnect;
  onNewShortcutConsumed: () => void;
  children?: ReactNode;
}) {
  const [targets, setTargets] = useState<RemoteTarget[]>([]);
  const [targetsClient, setTargetsClient] = useState<RemoteClient | null>(null);
  const [selected, setSelected] = useState("");
  const [protocol, setProtocol] = useState<RemoteProtocol>("ssh");
  const [loading, setLoading] = useState(true);
  const [revision, refresh] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [focused, setFocused] = useState<number | null>(null);
  const active = useRef(new Map<number, Connection>());
  const sequence = useRef(0);
  const lastShortcut = useRef<string | null>(null);
  const lastClient = useRef(client);

  useEffect(() => {
    if (lastClient.current === client) return;
    lastClient.current = client;
    for (const item of active.current.values()) item.abort.abort();
    active.current.clear();
    setConnections([]);
    setFocused(null);
    setTargets([]);
    setTargetsClient(null);
    setSelected("");
    setProtocol("ssh");
    setLoadError(false);
    setLoading(true);
    lastShortcut.current = null;
  }, [client]);

  useEffect(() => {
    if (!visible) return;
    let current = true;
    setLoading(true);
    setLoadError(false);
    client
      .targets()
      .then(
        (items) => {
          if (current) setTargets(items);
        },
        () => {
          if (current) setLoadError(true);
        },
      )
      .finally(() => {
        if (current) {
          setTargetsClient(client);
          setLoading(false);
        }
      });
    return () => {
      current = false;
    };
  }, [client, revision, visible]);

  useEffect(() => {
    if (!visible || !initialTarget) return;
    setSelected(initialTarget);
    if (
      initialProtocol === "rdp" ||
      initialProtocol === "vnc" ||
      initialProtocol === "ssh"
    ) {
      setProtocol(initialProtocol);
    }
    setFocused(null);
  }, [visible, initialTarget, initialProtocol, client]);

  useEffect(() => {
    const items = active.current;
    return () => {
      for (const item of items.values()) item.abort.abort();
    };
  }, []);
  const loadedTargets = targetsClient === client ? targets : [];
  const isLoading = loading || targetsClient !== client;
  const target = selected
    ? loadedTargets.find((item) => key(item) === selected)
    : loadedTargets[0];
  const currentProtocol = target?.protocols.includes(protocol)
    ? protocol
    : target?.protocols[0];

  function disconnect(id: number) {
    active.current.get(id)?.abort.abort();
    active.current.delete(id);
    setConnections((items) => items.filter((item) => item.id !== id));
    const next = connections.find((item) => item.id !== id);
    setFocused((current) => (current === id ? (next?.id ?? null) : current));
  }

  const start = useCallback(
    async (
      target: RemoteTarget,
      currentProtocol: RemoteProtocol,
      reuse = false,
      desktop?: DesktopPack,
    ) => {
      const identity = key(target);
      if (reuse) {
        const existing = Array.from(active.current.values()).find(
          (item) =>
            item.target === identity &&
            item.protocol === currentProtocol &&
            (!desktop || item.desktop === desktop) &&
            !item.abort.signal.aborted,
        );
        if (existing) {
          setFocused(existing.id);
          return;
        }
      }
      const attempt = new AbortController();
      const item: Connection = {
        id: ++sequence.current,
        destination: target,
        target: identity,
        protocol: currentProtocol,
        ...(desktop ? { desktop } : {}),
        startedAt: new Date().toISOString(),
        screen: document.createElement("div"),
        abort: attempt,
        status: "connecting",
      };
      item.screen.className = "hitchlet-remote-screen-body";
      active.current.set(item.id, item);
      setConnections((items) => [...items, item]);
      setFocused(item.id);

      const update = (status: Connection["status"]) => {
        setConnections((items) =>
          items.map((value) =>
            value.id === item.id ? { ...value, status } : value,
          ),
        );
      };
      const close = (failed: boolean) => {
        if (attempt.signal.aborted) return;
        attempt.abort();
        active.current.delete(item.id);
        update(failed ? "failed" : "closed");
      };
      try {
        const session = await client.open({
          kind: target.kind,
          id: target.id,
          protocol: currentProtocol,
          ...(desktop ? { desktop } : {}),
        });
        const cancel = () => {
          void client.close(session.id).catch(() => {});
        };
        attempt.signal.addEventListener("abort", cancel, { once: true });
        if (attempt.signal.aborted) {
          cancel();
          return;
        }
        const url = new URL(
          "/v1/remote/sessions/" + session.id + "/ws",
          window.location.origin,
        );
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        const { connectRemote } = await import("./remote-clients.js");
        attempt.signal.throwIfAborted();
        await connectRemote(currentProtocol, {
          host: item.screen,
          url: url.href,
          session,
          signal: attempt.signal,
          connected: () => {
            if (!attempt.signal.aborted) update("connected");
          },
          closed: close,
        });
      } catch {
        close(true);
      }
    },
    [client],
  );

  useEffect(() => {
    if (!visible || !autoConnect || !initialTarget) {
      lastShortcut.current = null;
      return;
    }
    if (isLoading) return;
    const [kind, id] = initialTarget.split(":");
    const reference: RemoteTarget | undefined =
      (initialDesktop || initialProtocol === "ssh") &&
      id &&
      (kind === "lease" || kind === "device")
        ? {
            kind,
            id,
            name: (kind === "lease" ? "Ticket " : "设备 ") + id.slice(0, 8),
            protocols: [initialDesktop ? "vnc" : "ssh"],
          }
        : undefined;
    const target =
      targets.find((candidate) => key(candidate) === initialTarget) ??
      reference;
    const selected = initialDesktop
      ? "vnc"
      : reference && initialProtocol === "ssh"
        ? "ssh"
        : (target?.protocols.find(
            (candidate) => candidate === initialProtocol,
          ) ?? (initialProtocol === null ? target?.protocols[0] : undefined));
    if (!target || !selected) return;
    const shortcut =
      autoConnect +
      ":" +
      initialTarget +
      ":" +
      selected +
      ":" +
      (initialDesktop ?? "");
    if (lastShortcut.current === shortcut) return;
    lastShortcut.current = shortcut;
    void start(
      target,
      selected,
      autoConnect === "reuse",
      initialDesktop ?? undefined,
    );
    if (autoConnect === "new") onNewShortcutConsumed();
  }, [
    visible,
    autoConnect,
    initialTarget,
    initialProtocol,
    initialDesktop,
    onNewShortcutConsumed,
    isLoading,
    targets,
    targetsClient,
    client,
    start,
  ]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (target && currentProtocol) void start(target, currentProtocol);
  }

  const configuring = focused === null;
  const sessionTabs = useMemo(
    () => ({
      tabs: connections.flatMap(
        ({
          id,
          target,
          protocol,
          desktop,
          status,
          startedAt,
        }): RemoteSessionTab[] =>
          status === "connecting" || status === "connected"
            ? [
                {
                  id,
                  target,
                  protocol,
                  status,
                  startedAt,
                  ...(desktop ? { desktop } : {}),
                },
              ]
            : [],
      ),
      focus: (id: number) => {
        if (active.current.has(id)) setFocused(id);
      },
    }),
    [connections],
  );

  const workspace = (
    <section
      className="hitchlet-remote"
      aria-label="远程连接"
      hidden={!visible}
    >
      <div
        className="hitchlet-remote-tabs hitchlet-remote-session-tabs"
        role="group"
        aria-label="远程会话"
      >
        <button
          type="button"
          aria-pressed={configuring}
          onClick={() => setFocused(null)}
        >
          新建连接
        </button>
        {connections.map((item) => (
          <div
            className="hitchlet-remote-tab"
            data-active={item.id === focused}
            key={item.id}
          >
            <button
              type="button"
              aria-pressed={item.id === focused}
              onClick={() => setFocused(item.id)}
            >
              {item.destination.name} ·{" "}
              <RemoteSessionLabel
                protocol={item.protocol}
                {...(item.desktop ? { desktop: item.desktop } : {})}
                startedAt={item.startedAt}
              />
            </button>
            <button
              type="button"
              className="hitchlet-remote-tab-close"
              aria-label={`关闭会话 · ${item.destination.name} · ${remoteProtocolLabels[item.protocol]}${item.desktop ? " · " + desktopPackLabels[item.desktop] : ""} · ${dateLabel(item.startedAt)}`}
              onClick={() => disconnect(item.id)}
            >
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="m4 4 8 8m0-8-8 8"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        ))}
      </div>
      <form
        className="hitchlet-remote-controls"
        hidden={!configuring}
        onSubmit={submit}
      >
        <div className="hitchlet-remote-row">
          <label>
            连接目标
            <select
              disabled={isLoading || !loadedTargets.length}
              value={target ? key(target) : ""}
              onChange={(event) => {
                setSelected(event.target.value);
              }}
            >
              {!target ? (
                <option value="">
                  {isLoading
                    ? "正在读取…"
                    : loadedTargets.length
                      ? "选择连接目标"
                      : "暂无可连接目标"}
                </option>
              ) : null}
              {loadedTargets.map((item) => (
                <option key={key(item)} value={key(item)}>
                  {item.kind === "device" ? "设备 · " : ""}
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={isLoading}
            onClick={() => refresh((n) => n + 1)}
          >
            刷新
          </button>
          {target ? (
            <div
              className="hitchlet-remote-tabs"
              role="group"
              aria-label="远程协议"
            >
              {target.protocols.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={currentProtocol === item}
                  onClick={() => {
                    setProtocol(item);
                  }}
                >
                  {remoteProtocolLabels[item]}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {loadError ? <p role="alert">无法读取连接目标，请刷新重试。</p> : null}
        <div className="hitchlet-remote-row">
          <button
            type="submit"
            disabled={isLoading || !target || !currentProtocol}
          >
            连接
          </button>
        </div>
      </form>
      {connections.map((item) => (
        <RemoteScreen
          key={item.id}
          item={item}
          visible={visible && item.id === focused}
          retry={() => {
            disconnect(item.id);
            void start(item.destination, item.protocol, false, item.desktop);
          }}
        />
      ))}
    </section>
  );
  return (
    <RemoteSessionTabsContext.Provider value={sessionTabs}>
      {workspace}
      {children}
    </RemoteSessionTabsContext.Provider>
  );
}

function RemoteScreen({
  item,
  visible,
  retry,
}: {
  item: Connection;
  visible: boolean;
  retry: () => void;
}) {
  const screen = item.screen;
  const mount = useCallback(
    (node: HTMLDivElement | null) => {
      node?.replaceChildren(screen);
    },
    [screen],
  );
  const { status } = item;
  const message = {
    connecting: "正在连接…",
    connected: "",
    closed: "会话已结束",
    failed: item.desktop
      ? "未能连接 " + desktopPackLabels[item.desktop]
      : "连接失败",
  }[status];
  return (
    <div
      hidden={!visible}
      className="hitchlet-remote-session"
      data-status={status}
    >
      <div
        ref={mount}
        className={`hitchlet-remote-screen hitchlet-remote-screen--${item.protocol}`}
      />
      {message ? (
        <div className="hitchlet-remote-session-message">
          <span role={status === "failed" ? "alert" : "status"}>{message}</span>
          {status !== "connecting" ? (
            <button type="button" onClick={retry}>
              重试
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
