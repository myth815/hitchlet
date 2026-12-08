import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import type {
  NativeArchitecture,
  TopologyEntry,
} from "./resource-topology-model.js";
import { followWorkspaceLink, type Navigate } from "./workspace-route.js";
import {
  osFamilyLabels,
  resourceNodeIndicator,
  resourceNodeRuntimeLabel,
  resourceNodeStatusLabel,
} from "./resource-node-display.js";
import "./resource-topology.css";

/** Reachability of the Hitchlet controller from this browser. */
export type HitchletConnection = "connecting" | "connected" | "unavailable";

const connectionLabels: Readonly<Record<HitchletConnection, string>> = {
  connecting: "连接中",
  connected: "已连接",
  unavailable: "无法连接",
};

const nodeWidth = 216;
const nodeHeight = 86;
const columnStep = nodeWidth + 34;
const rowStep = nodeHeight + 60;
const padding = 36;
const minimumZoom = 0.5;
const maximumZoom = 1.5;
const labels: Readonly<Record<TopologyEntry["kind"], string>> = {
  installation: "控制器",
  "public-cloud": "公有云",
  "private-cloud": "私有云",
  "cloud-account": "云账号",
  "cloud-vm": "云虚拟机",
  machine: "物理主机",
  pool: "容量池",
  node: "运行节点",
  allocation: "环境分配",
};

const architectureLabels: Readonly<Record<NativeArchitecture, string>> = {
  amd64: "x86-64",
  arm64: "ARM64",
};

/**
 * Renders the platform mark that accompanies a runtime node's readable label.
 * @param props - The platform represented by the node.
 * @returns The decorative platform mark.
 */
function ResourcePlatformIcon({
  platform,
}: {
  readonly platform: keyof typeof osFamilyLabels | "docker" | "virtualization";
}): ReactNode {
  const glyphs: Readonly<Record<typeof platform, ReactNode>> = {
    windows: <path d="M2 2h9v9H2zm11 0h9v9h-9zM2 13h9v9H2zm11 0h9v9h-9z" />,
    macos: (
      <path d="M14.9 4.5c.8-.9 1.1-2 .9-3.1-1.2.1-2.3.7-3 1.5-.7.8-1.1 1.9-1 2.9 1.2.1 2.4-.5 3.1-1.3Zm4.6 13.4c-.7 1.2-1.2 2-2 3-.6.7-1.2 1.3-2.1 1.3-1.3 0-1.7-.8-3.3-.8s-2.1.8-3.4.8c-.9 0-1.5-.6-2.1-1.3C5.2 19.3 3 15.9 3 12.5c0-3.6 2.4-5.9 5-5.9 1.4 0 2.6.8 3.6.8s2.5-.9 4.2-.9c1.9 0 3.3 1 4 2-1.6 1-2.4 2.2-2.4 3.9 0 1.9 1.1 3.4 2.9 4.1-.2.5-.5 1-.8 1.4Z" />
    ),
    linux: (
      <>
        <path d="M6.6 9.6c0-4.2 1.8-7.3 5.4-7.3s5.4 3.1 5.4 7.3c0 1.6 2.1 3.4 2.9 6.5.3 1.3.1 2.4-.6 2.7-.9.3-1.5-.6-2.2-1.8.1 2.2-1.7 4.4-5.5 4.4s-5.6-2.2-5.5-4.4c-.7 1.2-1.3 2.1-2.2 1.8-.7-.3-.9-1.4-.6-2.7.8-3.1 2.9-4.9 2.9-6.5Z" />
        <path
          fill="var(--platform-icon-background)"
          d="M11.2 7.3c0 .9-.4 1.4-.9 1.4s-1-.5-1-1.4.5-1.4 1-1.4.9.5.9 1.4Zm3.5 0c0 .9-.5 1.4-1 1.4s-.9-.5-.9-1.4.4-1.4.9-1.4 1 .5 1 1.4ZM10 10l2-.8 2 .8-2 1.2-2-1.2Zm6 6c0 2.2-1.6 3.6-4 3.6S8 18.2 8 16s1.8-4 4-4 4 1.8 4 4Z"
        />
        <path d="M5.3 19.3c1.1-.5 2.5-.4 3.5.5.7.7.1 1.6-1.1 1.8l-3 .5c-1.4.2-1.9-1.1-.7-1.9l1.3-.9Zm10 2.3c-1.2-.2-1.8-1.1-1.1-1.8 1-.9 2.4-1 3.5-.5l1.3.9c1.2.8.7 2.1-.7 1.9l-3-.5Z" />
      </>
    ),
    virtualization: (
      <path
        d="M2 4h20v13H2zM8 21h8m-4-4v4M7 8l2.5 5L12 8m2 5V8l2 3 2-3v5"
        fill="none"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeLinecap="round"
        strokeWidth="1.6"
      />
    ),
    docker: (
      <>
        <path d="M3 8h3v3H3zm4 0h3v3H7zm4 0h3v3h-3zm4 0h3v3h-3zm-4-4h3v3h-3Z" />
        <path d="M21.6 8.2c.6.1 1.4.4 1.9.8-.6 1.5-2.1 2.3-4 2.4-1.9 4.9-5.5 7.5-11.4 7.5-4.4 0-6.7-2.3-7-5.8 0-.6.3-1 .9-1h15.3l1.1-.3c-.4-1.2-.1-2.4.6-3.6.7.5 1.3 1.1 1.6 1.7.2-.7.5-1.2 1-1.7Z" />
      </>
    ),
  };

  return (
    <svg
      className="resource-platform-icon"
      data-platform-icon={platform}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      {glyphs[platform]}
    </svg>
  );
}

interface Position {
  readonly item: TopologyEntry;
  readonly parent: string | null;
  readonly depth: number;
  x: number;
  readonly y: number;
}

interface Layout {
  readonly nodes: ReadonlyMap<string, Position>;
  readonly width: number;
  readonly height: number;
}

/**
 * Lays out the visible dependency tree from top to bottom, centering parents above their children.
 * @param items - Machine dependency rows from the controller.
 * @returns Node positions and canvas bounds.
 */
function layoutTopology(items: readonly TopologyEntry[]): Layout {
  const byKey = new Map<string, TopologyEntry>(
    items.map((item) => [item.key, item]),
  );
  const descendants = new Map<string, TopologyEntry[]>();
  const roots: TopologyEntry[] = [];
  for (const item of byKey.values()) {
    if (item.parentKey === null || !byKey.has(item.parentKey)) {
      roots.push(item);
    } else {
      const siblings = descendants.get(item.parentKey) ?? [];
      siblings.push(item);
      descendants.set(item.parentKey, siblings);
    }
  }

  const nodes = new Map<string, Position>();
  let lane = padding;
  let right = nodeWidth;
  let bottom = nodeHeight;

  function place(
    item: TopologyEntry,
    parent: string | null,
    depth: number,
  ): Position {
    const position: Position = {
      item,
      parent,
      depth,
      x: lane,
      y: padding + depth * rowStep,
    };
    nodes.set(item.key, position);
    const children: Position[] = [];
    for (const child of descendants.get(item.key) ?? []) {
      if (!nodes.has(child.key))
        children.push(place(child, item.key, depth + 1));
    }
    const first = children[0];
    const last = children.at(-1);
    if (first && last) position.x = (first.x + last.x) / 2;
    else lane += columnStep;
    right = Math.max(right, position.x + nodeWidth);
    bottom = Math.max(bottom, position.y + nodeHeight);
    return position;
  }

  for (const item of [...roots, ...byKey.values()]) {
    if (nodes.has(item.key)) continue;
    place(item, null, 0);
    lane += 16;
  }

  return { nodes, width: right + padding, height: bottom + padding };
}

/** Formats a claim for the node's compact capacity row. */
function claimSummary(item: TopologyEntry): string {
  if (!("claimed" in item)) return labels[item.kind];
  const { cpuMillis, memoryMiB, scratchMiB } = item.claimed;
  const memory =
    memoryMiB > 0 && memoryMiB % 1024 === 0
      ? `${memoryMiB / 1024} GiB`
      : `${memoryMiB} MiB`;
  const scratch =
    scratchMiB > 0 && scratchMiB % 1024 === 0
      ? `${scratchMiB / 1024} GiB`
      : `${scratchMiB} MiB`;
  return item.kind === "node"
    ? "运行时接入"
    : `${cpuMillis / 1000} vCPU · ${memory} · ${scratch}`;
}

/** Draws a top-to-bottom dependency edge between two resource cards. */
function edgePath(parent: Position, child: Position): string {
  const from = parent.y + nodeHeight;
  const to = child.y;
  const middle = from + (to - from) * 0.58;
  const start = parent.x + nodeWidth / 2;
  const end = child.x + nodeWidth / 2;
  return `M ${start} ${from} C ${start} ${middle}, ${end} ${middle}, ${end} ${to}`;
}

interface CanvasProps {
  readonly items: readonly TopologyEntry[];
  readonly connection: HitchletConnection;
  readonly selected: string | null;
  readonly hrefFor: (item: TopologyEntry) => string | null;
  readonly navigate: Navigate;
  readonly branches?: ReadonlySet<string>;
  readonly expanded?: ReadonlySet<string>;
  readonly onToggle?: (key: string) => void;
  readonly onAddMachine?: () => void;
}

interface Drag {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly originX: number;
  readonly originY: number;
}

interface CanvasView {
  readonly x: number;
  readonly y: number;
  readonly zoom: number | "fit" | null;
}

const initialView: CanvasView = { x: 0, y: 0, zoom: null };
const wheelPanSpeed = 0.5;

/**
 * Shows the controller's dependency tree as connected interactive resource cards.
 * @param props - Resource rows, active selection and workspace navigation.
 * @returns A scrollable, zoomable topology canvas.
 */
export function ResourceTopologyCanvas({
  items,
  connection,
  selected,
  hrefFor,
  navigate,
  branches,
  expanded,
  onToggle,
  onAddMachine,
}: CanvasProps): ReactNode {
  const connectionLabelId = useId();
  const layout = useMemo(() => layoutTopology(items), [items]);
  const [view, setView] = useState<CanvasView>(initialView);
  const [size, setSize] = useState({ width: 0, height: 0, top: 0 });
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const selectedNode = selected ? layout.nodes.get(selected) : undefined;
  const selectedX = selectedNode?.x;
  const selectedY = selectedNode?.y;
  const fit =
    size.width && size.height
      ? Math.min(1, size.width / layout.width, size.height / layout.height)
      : 1;
  const zoomFloor = Math.min(minimumZoom, fit);
  const defaultScale = Math.min(0.84, Math.max(0.7, fit));
  const scale = view.zoom === "fit" ? fit : (view.zoom ?? defaultScale);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    function measure(): void {
      if (!element) return;
      const styles = getComputedStyle(element);
      const top = parseFloat(styles.paddingBlockStart) || 0;
      const width = Math.max(
        0,
        element.clientWidth - (parseFloat(styles.paddingInlineEnd) || 0),
      );
      const height = Math.max(
        0,
        element.clientHeight - top - (parseFloat(styles.paddingBlockEnd) || 0),
      );
      setSize((current) =>
        current.width === width &&
        current.height === height &&
        current.top === top
          ? current
          : { width, height, top },
      );
    }
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    measure();
    return () => observer?.disconnect();
  }, []);

  function moveBy(x: number, y: number): void {
    if (x === 0 && y === 0) return;
    setView((current) => ({ ...current, x: current.x + x, y: current.y + y }));
  }

  function revealCard(card: Element): void {
    const element = viewport.current;
    if (!element || !size.width || !size.height) return;
    const frame = element.getBoundingClientRect();
    const position = card.getBoundingClientRect();
    const top = frame.top + size.top;
    moveBy(
      position.left < frame.left || position.right > frame.left + size.width
        ? frame.left + (size.width - position.width) / 2 - position.left
        : 0,
      position.top < top || position.bottom > top + size.height
        ? top + (size.height - position.height) / 2 - position.top
        : 0,
    );
  }

  useLayoutEffect(() => {
    const card = viewport.current?.querySelector(
      ".resource-node-select[aria-current]",
    );
    if (card) revealCard(card);
  }, [selected, selectedX, selectedY, size.width, size.height, size.top]);

  function zoomAt(
    update: (scale: number) => number,
    x: number,
    y: number,
  ): void {
    setView((current) => {
      const previous =
        current.zoom === "fit" ? fit : (current.zoom ?? defaultScale);
      const next = Math.max(zoomFloor, Math.min(maximumZoom, update(previous)));
      if (next === previous) return current;
      const spaceBefore = Math.max(
        0,
        (size.width - layout.width * previous) / 2,
      );
      const spaceAfter = Math.max(0, (size.width - layout.width * next) / 2);
      return {
        x: x - ((x - current.x - spaceBefore) * next) / previous - spaceAfter,
        y: y - ((y - current.y) * next) / previous,
        zoom: next,
      };
    });
  }

  function adjustZoom(increase: boolean): void {
    zoomAt(
      (previous) => previous + (increase ? 0.15 : -0.15),
      size.width / 2,
      size.height / 2,
    );
  }

  function wheel(event: WheelEvent): void {
    const element = viewport.current;
    if (!element) return;
    event.preventDefault();
    if (event.ctrlKey) {
      const frame = element.getBoundingClientRect();
      zoomAt(
        (previous) => previous * Math.exp(-event.deltaY * 0.012),
        event.clientX - frame.left,
        event.clientY - frame.top - size.top,
      );
      return;
    }
    const unitX =
      event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? size.width : 16;
    const unitY =
      event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? size.height : 16;
    const x =
      event.deltaX *
      (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : unitX);
    const y =
      event.deltaY *
      (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : unitY);
    moveBy(-x * wheelPanSpeed, -y * wheelPanSpeed);
  }

  const latestWheel = useRef(wheel);
  latestWheel.current = wheel;
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    function handleWheel(event: WheelEvent): void {
      latestWheel.current(event);
    }
    element.addEventListener("wheel", handleWheel, { passive: false });
    return () => element.removeEventListener("wheel", handleWheel);
  }, []);

  function fitCanvas(): void {
    setView({ x: 0, y: 0, zoom: "fit" });
  }

  function startPan(event: PointerEvent<HTMLDivElement>): void {
    if (
      drag.current ||
      event.button !== 0 ||
      (event.target instanceof Element &&
        event.target.closest(".resource-topology-node"))
    )
      return;
    const element = event.currentTarget;
    element.setPointerCapture?.(event.pointerId);
    element.dataset.dragging = "true";
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      originX: view.x,
      originY: view.y,
    };
  }

  function pan(event: PointerEvent<HTMLDivElement>): void {
    const original = drag.current;
    if (!original || original.id !== event.pointerId) return;
    const x = original.originX + event.clientX - original.x;
    const y = original.originY + event.clientY - original.y;
    setView((current) => ({ ...current, x, y }));
  }

  function stopPan(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  function panByKey(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.target !== event.currentTarget) return;
    const offset = {
      ArrowDown: [0, -48],
      ArrowUp: [0, 48],
      ArrowLeft: [48, 0],
      ArrowRight: [-48, 0],
    }[event.key];
    if (!offset) return;
    event.preventDefault();
    moveBy(offset[0]!, offset[1]!);
  }

  function revealFocusedCard(event: FocusEvent<HTMLDivElement>): void {
    const card = event.target.closest(".resource-topology-node");
    if (card) revealCard(card);
  }

  return (
    <div className="resource-topology">
      <div
        ref={viewport}
        className="resource-topology-viewport"
        role="region"
        aria-label="资源拓扑画布"
        tabIndex={0}
        onKeyDown={panByKey}
        onFocusCapture={revealFocusedCard}
        onPointerDown={startPan}
        onPointerMove={pan}
        onPointerUp={stopPan}
        onPointerCancel={stopPan}
        onLostPointerCapture={stopPan}
      >
        <div
          className="resource-topology-scroll"
          style={{
            width: layout.width * scale,
            height: layout.height * scale,
            transform: `translate(${view.x}px, ${view.y}px)`,
          }}
        >
          <div
            className="resource-topology-stage"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `scale(${scale})`,
            }}
          >
            <svg
              className="resource-topology-edges"
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
              focusable="false"
            >
              {Array.from(layout.nodes.values(), (node) => {
                const parent = node.parent
                  ? layout.nodes.get(node.parent)
                  : null;
                return parent ? (
                  <path
                    data-topology-edge="true"
                    data-depth={node.depth + 1}
                    key={node.item.key}
                    d={edgePath(parent, node)}
                  />
                ) : null;
              })}
            </svg>
            {Array.from(
              layout.nodes.values(),
              ({ item, parent, depth, x, y }) => {
                const runtime = "runtime" in item ? item.runtime : undefined;
                const platformLabel = resourceNodeRuntimeLabel(runtime);
                const nativeArchitecture =
                  runtime?.kind === "os"
                    ? runtime.architecture
                    : item.nativeArchitecture;
                const label =
                  runtime?.kind === "docker-engine"
                    ? "Docker Engine"
                    : runtime?.kind === "virtual-machine-engine"
                      ? "虚拟化引擎"
                      : item.kind === "allocation" && runtime?.kind === "os"
                        ? "Virtual Machine"
                        : labels[item.kind];
                const capacity = claimSummary(item);
                const resource = "claimed" in item ? item : null;
                const connected = connection === "connected";
                const statusLabel = resource
                  ? resourceNodeStatusLabel(resource.status, connected)
                  : null;
                const indicator = resource
                  ? resourceNodeIndicator(resource.status, connected)
                  : null;
                const href = hrefFor(item);
                const isSelected = selected === item.key;
                const canExpand = branches?.has(item.key);
                const isExpanded = expanded?.has(item.key) ?? false;
                const title = !("claimed" in item)
                  ? item.name
                  : [
                      item.name,
                      platformLabel ??
                        (runtime?.kind === "os"
                          ? osFamilyLabels[runtime.os]
                          : label),
                      ...(item.kind === "allocation" ? [item.id] : []),
                      capacity,
                    ].join(" · ");
                const style: CSSProperties = {
                  left: x,
                  top: y,
                  width: nodeWidth,
                  height: nodeHeight,
                };
                const content = (
                  <>
                    {runtime ? (
                      <ResourcePlatformIcon
                        platform={
                          runtime.kind === "os"
                            ? runtime.os
                            : runtime.kind === "docker-engine"
                              ? "docker"
                              : "virtualization"
                        }
                      />
                    ) : null}
                    <strong>{item.name}</strong>
                    {item.kind === "installation" ? (
                      <small
                        id={connectionLabelId}
                        className="resource-root-connection"
                        data-connection={connection}
                      >
                        {connectionLabels[connection]}
                      </small>
                    ) : platformLabel ? (
                      <span
                        className="resource-runtime-badge"
                        title={platformLabel}
                      >
                        {platformLabel}
                      </span>
                    ) : !runtime &&
                      (item.kind === "cloud-account" ||
                        item.kind === "cloud-vm") ? (
                      <small>{label}</small>
                    ) : null}
                    {statusLabel && indicator !== "running" && (
                      <small
                        className="resource-node-status"
                        data-resource-status
                      >
                        {statusLabel}
                      </small>
                    )}
                    {nativeArchitecture ? (
                      <span
                        className="resource-architecture-corner"
                        data-architecture={nativeArchitecture}
                      >
                        <span>{architectureLabels[nativeArchitecture]}</span>
                      </span>
                    ) : null}
                  </>
                );

                return (
                  <div
                    key={item.key}
                    className="resource-topology-node"
                    data-resource-kind={item.kind}
                    data-runtime-kind={runtime?.kind}
                    data-native-architecture={nativeArchitecture}
                    data-status-indicator={indicator ?? undefined}
                    data-resource-id={item.id}
                    data-node-key={item.key}
                    data-depth={depth + 1}
                    data-expanded={isExpanded || undefined}
                    data-connected={parent !== null}
                    data-selected={isSelected}
                    style={style}
                  >
                    {indicator && (
                      <span
                        className="resource-node-indicator"
                        role={indicator === "running" ? "img" : undefined}
                        aria-label={
                          indicator === "running"
                            ? (statusLabel ?? undefined)
                            : undefined
                        }
                        aria-hidden={indicator === "running" ? undefined : true}
                      >
                        {indicator === "error" ? "!" : null}
                      </span>
                    )}
                    {href ? (
                      <a
                        className="resource-node-select"
                        data-resource-id={item.id}
                        href={href}
                        title={title}
                        aria-label={
                          item.kind === "installation" ? item.name : undefined
                        }
                        aria-describedby={
                          item.kind === "installation"
                            ? connectionLabelId
                            : undefined
                        }
                        aria-current={
                          isSelected
                            ? item.kind === "allocation"
                              ? "location"
                              : "page"
                            : undefined
                        }
                        onClick={(event) =>
                          followWorkspaceLink(event, navigate)
                        }
                      >
                        {content}
                      </a>
                    ) : (
                      <div
                        className="resource-node-select"
                        role="group"
                        aria-label={title}
                      >
                        {content}
                      </div>
                    )}
                    {canExpand ||
                    (item.kind === "installation" && onAddMachine) ? (
                      <div className="resource-branches">
                        {canExpand ? (
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            aria-label={`${isExpanded ? "收起" : "展开"} ${item.name} 的下一级`}
                            onClick={() => onToggle?.(item.key)}
                          >
                            <svg
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.4"
                              aria-hidden="true"
                            >
                              <path d="M4 2.5v8a2 2 0 0 0 2 2h5M4 5.5h7" />
                              <circle cx="12" cy="5.5" r="1.5" />
                              <circle cx="12" cy="12.5" r="1.5" />
                            </svg>
                            <span aria-hidden="true">
                              {isExpanded ? "−" : "+"}
                            </span>
                          </button>
                        ) : null}
                        {item.kind === "installation" && onAddMachine ? (
                          <button type="button" onClick={onAddMachine}>
                            ＋ 添加设备
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              },
            )}
          </div>
        </div>
      </div>
      <div
        className="resource-topology-controls"
        role="group"
        aria-label="拓扑缩放"
      >
        <button
          type="button"
          aria-label="放大拓扑"
          title="放大"
          onClick={() => adjustZoom(true)}
          disabled={scale >= maximumZoom}
        >
          ＋
        </button>
        <button
          type="button"
          aria-label="缩小拓扑"
          title="缩小"
          onClick={() => adjustZoom(false)}
          disabled={scale <= zoomFloor}
        >
          −
        </button>
        <button
          type="button"
          aria-label="适应窗口"
          title="适应窗口"
          onClick={fitCanvas}
        >
          <svg
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden="true"
          >
            <path d="M2.5 6V2.5H6M10 2.5h3.5V6m0 4v3.5H10m-4 0H2.5V10" />
          </svg>
        </button>
      </div>
    </div>
  );
}
