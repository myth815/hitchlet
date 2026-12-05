import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from "react";
import type { HitchletClient } from "@hitchlet/sdk";
import { followWorkspaceLink, type Navigate } from "./workspace-route.js";
import "./resource-topology.css";

/** An authoritative row in the machine dependency tree. */
export type TreeEntry = Awaited<
  ReturnType<HitchletClient["admin"]["machines"]>
>[number]["dependencyTree"][number];

const nodeWidth = 164;
const nodeHeight = 62;
const columnStep = nodeWidth + 46;
const rowStep = nodeHeight + 22;
const padding = 30;
const minimumZoom = 0.25;
const maximumZoom = 1.75;
const labels: Readonly<Record<TreeEntry["kind"], string>> = {
  machine: "物理主机",
  pool: "容量池",
  node: "运行节点",
  allocation: "环境分配",
};

interface Position {
  readonly item: TreeEntry;
  readonly parent: string | null;
  readonly x: number;
  y: number;
}

interface Layout {
  readonly nodes: ReadonlyMap<string, Position>;
  readonly width: number;
  readonly height: number;
}

/**
 * Lays out dependency roots separately, with one lane per leaf and depth in columns.
 * @param items - Machine dependency rows from the controller.
 * @returns Node positions and canvas bounds.
 */
function layoutTopology(items: readonly TreeEntry[]): Layout {
  const byKey = new Map<string, TreeEntry>(
    items.map((item) => [item.key, item]),
  );
  const descendants = new Map<string, TreeEntry[]>();
  const roots: TreeEntry[] = [];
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
    item: TreeEntry,
    parent: string | null,
    depth: number,
  ): Position {
    const position: Position = {
      item,
      parent,
      x: padding + depth * columnStep,
      y: lane,
    };
    nodes.set(item.key, position);
    const children: Position[] = [];
    for (const child of descendants.get(item.key) ?? []) {
      if (!nodes.has(child.key))
        children.push(place(child, item.key, depth + 1));
    }
    const first = children[0];
    const last = children.at(-1);
    if (first && last) position.y = (first.y + last.y) / 2;
    else lane += rowStep;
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
function claimSummary(item: TreeEntry): string {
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

/** Draws the depth edge between two connected cards. */
function edgePath(parent: Position, child: Position): string {
  const start = parent.x + nodeWidth;
  const end = child.x;
  const middle = (start + end) / 2;
  const from = parent.y + nodeHeight / 2;
  const to = child.y + nodeHeight / 2;
  return `M ${start} ${from} C ${middle} ${from}, ${middle} ${to}, ${end} ${to}`;
}

interface CanvasProps {
  readonly items: readonly TreeEntry[];
  readonly selected: string | null;
  readonly hrefFor: (item: TreeEntry) => string | null;
  readonly navigate: Navigate;
}

interface Drag {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly left: number;
  readonly top: number;
}

/**
 * Shows the controller's dependency tree as connected interactive resource cards.
 * @param props - Resource rows, active selection and workspace navigation.
 * @returns A scrollable, zoomable topology canvas.
 */
export function ResourceTopologyCanvas({
  items,
  selected,
  hrefFor,
  navigate,
}: CanvasProps): ReactNode {
  const layout = useMemo(() => layoutTopology(items), [items]);
  const [zoom, setZoom] = useState<number | "fit" | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const nextScroll = useRef<{ left: number; top: number } | null>(null);
  const selectedNode = selected ? layout.nodes.get(selected) : undefined;
  const selectedX = selectedNode?.x;
  const selectedY = selectedNode?.y;
  const fit =
    size.width && size.height
      ? Math.min(1, size.width / layout.width, size.height / layout.height)
      : 1;
  const zoomFloor = Math.min(minimumZoom, fit);
  const scale = zoom === "fit" ? fit : (zoom ?? Math.max(0.7, fit));

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    function measure(): void {
      if (!element) return;
      const width = element.clientWidth;
      const height = element.clientHeight;
      setSize((current) =>
        current.width === width && current.height === height
          ? current
          : { width, height },
      );
    }
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    measure();
    return () => observer?.disconnect();
  }, []);

  useLayoutEffect(() => {
    const pending = nextScroll.current;
    const element = viewport.current;
    if (!pending || !element) return;
    element.scrollLeft = pending.left;
    element.scrollTop = pending.top;
    nextScroll.current = null;
  }, [scale]);

  useLayoutEffect(() => {
    const element = viewport.current;
    const card = element?.querySelector(
      ".resource-topology-node[aria-current]",
    );
    if (!element || !card) return;
    const frame = element.getBoundingClientRect();
    const position = card.getBoundingClientRect();
    if (position.left < frame.left || position.right > frame.right)
      element.scrollLeft +=
        position.left - frame.left - (frame.width - position.width) / 2;
    if (position.top < frame.top || position.bottom > frame.bottom)
      element.scrollTop +=
        position.top - frame.top - (frame.height - position.height) / 2;
  }, [selected, selectedX, selectedY, size.width, size.height]);

  function adjustZoom(increase: boolean): void {
    const element = viewport.current;
    const next = Math.max(
      zoomFloor,
      Math.min(maximumZoom, scale + (increase ? 0.15 : -0.15)),
    );
    if (element && next !== scale) {
      const horizontalCenter = element.clientWidth / 2;
      const verticalCenter = element.clientHeight / 2;
      nextScroll.current = {
        left:
          ((element.scrollLeft + horizontalCenter) * next) / scale -
          horizontalCenter,
        top:
          ((element.scrollTop + verticalCenter) * next) / scale -
          verticalCenter,
      };
    }
    setZoom(next);
  }

  function fitCanvas(): void {
    const element = viewport.current;
    if (element) {
      element.scrollLeft = 0;
      element.scrollTop = 0;
    }
    setZoom("fit");
  }

  function startPan(event: PointerEvent<HTMLDivElement>): void {
    if (
      event.pointerType === "touch" ||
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
      left: element.scrollLeft,
      top: element.scrollTop,
    };
  }

  function pan(event: PointerEvent<HTMLDivElement>): void {
    const original = drag.current;
    if (!original || original.id !== event.pointerId) return;
    event.currentTarget.scrollLeft = original.left + original.x - event.clientX;
    event.currentTarget.scrollTop = original.top + original.y - event.clientY;
  }

  function stopPan(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  return (
    <div className="resource-topology">
      <div
        ref={viewport}
        className="resource-topology-viewport"
        role="region"
        aria-label="资源拓扑画布"
        tabIndex={0}
        onPointerDown={startPan}
        onPointerMove={pan}
        onPointerUp={stopPan}
        onPointerCancel={stopPan}
        onLostPointerCapture={stopPan}
      >
        <div
          className="resource-topology-scroll"
          style={{ width: layout.width * scale, height: layout.height * scale }}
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
                    key={node.item.key}
                    d={edgePath(parent, node)}
                  />
                ) : null;
              })}
            </svg>
            {Array.from(layout.nodes.values(), ({ item, parent, x, y }) => {
              const label = labels[item.kind];
              const caption =
                item.kind === "allocation"
                  ? `${label} · ${item.id.slice(0, 8)}`
                  : label;
              const capacity = claimSummary(item);
              const href = hrefFor(item);
              const style: CSSProperties = {
                left: x,
                top: y,
                width: nodeWidth,
                height: nodeHeight,
              };
              const content = (
                <>
                  <small>{caption}</small>
                  <strong>{item.name}</strong>
                  <span>{capacity}</span>
                </>
              );
              const attributes = {
                className: "resource-topology-node",
                "data-resource-kind": item.kind,
                "data-resource-id": item.id,
                "data-node-key": item.key,
                "data-connected": parent !== null,
                title:
                  item.kind === "allocation"
                    ? `${item.name} · ${label} ${item.id} · ${capacity}`
                    : `${item.name} · ${label} · ${capacity}`,
                style,
              };
              return href ? (
                <a
                  key={item.key}
                  {...attributes}
                  href={href}
                  aria-current={
                    selected === item.key
                      ? item.kind === "allocation"
                        ? "location"
                        : "page"
                      : undefined
                  }
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                >
                  {content}
                </a>
              ) : (
                <div
                  key={item.key}
                  {...attributes}
                  tabIndex={0}
                  role="group"
                  aria-label={attributes.title}
                >
                  {content}
                </div>
              );
            })}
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
          aria-label="缩小拓扑"
          title="缩小"
          onClick={() => adjustZoom(false)}
          disabled={scale <= zoomFloor}
        >
          −
        </button>
        <span aria-label="当前缩放">{Math.round(scale * 100)}%</span>
        <button
          type="button"
          aria-label="放大拓扑"
          title="放大"
          onClick={() => adjustZoom(true)}
          disabled={scale >= maximumZoom}
        >
          ＋
        </button>
        <button type="button" onClick={fitCanvas}>
          适应窗口
        </button>
      </div>
    </div>
  );
}
