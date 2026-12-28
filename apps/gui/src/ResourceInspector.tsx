import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import "./resource-topology.css";

const preferenceKey = "hitchlet.resourceInspector.width";
const minimumWidth = 300;

export interface InspectorSection {
  readonly id:
    | "info"
    | "profile"
    | "config"
    | "register"
    | "peripherals"
    | "tickets"
    | "ledger";
  readonly content: ReactNode;
}

const sectionLabels: Readonly<Record<InspectorSection["id"], string>> = {
  info: "信息",
  profile: "Profile",
  config: "配置",
  register: "登记",
  peripherals: "外围设备",
  tickets: "Ticket",
  ledger: "账本",
};

/**
 * Displays the sections available for the selected resource.
 * @param props - Available sections and the first section to select.
 * @returns A keyboard-accessible set of tabs and the active section.
 */
export function InspectorSections({
  sections,
  initial = "info",
}: {
  readonly sections: readonly InspectorSection[];
  readonly initial?: InspectorSection["id"];
}) {
  return (
    <WorkbenchSections
      label="资源详情"
      initial={initial}
      sections={sections.map((section) => ({
        ...section,
        label: sectionLabels[section.id],
      }))}
    />
  );
}

/** Renders the workbench tabs with keyboard navigation and optional sibling controls. */
export function WorkbenchSections({
  sections,
  initial,
  label,
  controls,
}: {
  readonly sections: readonly {
    readonly id: string;
    readonly label: string;
    readonly tip?: string;
    readonly content: ReactNode;
  }[];
  readonly initial?: string;
  readonly label: string;
  readonly controls?: ReactNode;
}) {
  const scope = useId();
  const [requested, setRequested] = useState(initial);
  const list = useRef<HTMLDivElement>(null);
  const active =
    sections.find((section) => section.id === requested) ?? sections[0];
  if (!active) return null;
  const tabs = (
    <div
      ref={list}
      className="resource-inspector-tabs"
      role="tablist"
      aria-label={label}
      onKeyDown={(event) => {
        const current = sections.indexOf(active);
        const size = sections.length;
        const destinations: Readonly<Record<string, number | undefined>> = {
          ArrowLeft: (current - 1 + size) % size,
          ArrowRight: (current + 1) % size,
          Home: 0,
          End: size - 1,
        };
        const next = destinations[event.key];
        if (next === undefined) return;
        const section = sections[next];
        if (!section) return;
        event.preventDefault();
        setRequested(section.id);
        list.current?.querySelectorAll("button")[next]?.focus();
      }}
    >
      {sections.map(({ id, label: sectionLabel, tip }) => (
        <button
          type="button"
          role="tab"
          title={tip}
          aria-description={tip}
          key={id}
          id={`${scope}-tab-${id}`}
          aria-controls={`${scope}-panel-${id}`}
          aria-selected={active.id === id}
          tabIndex={active.id === id ? 0 : -1}
          onClick={() => setRequested(id)}
        >
          {sectionLabel}
        </button>
      ))}
    </div>
  );
  return (
    <>
      {controls ? (
        <div className="workbench-tab-toolbar">
          {tabs}
          {controls}
        </div>
      ) : (
        tabs
      )}
      {sections.map(({ id, content }) => (
        <div
          key={id}
          role="tabpanel"
          id={`${scope}-panel-${id}`}
          aria-labelledby={`${scope}-tab-${id}`}
          hidden={active.id !== id}
          tabIndex={0}
        >
          {active.id === id ? content : null}
        </div>
      ))}
    </>
  );
}

/** Opens an independently scrolling properties panel over the resource canvas. */
export function ResourceInspector({
  title,
  onClose,
  children,
}: {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const [preference, setPreference] = useState(() => {
    try {
      return Number(localStorage.getItem(preferenceKey)) || null;
    } catch {
      return null;
    }
  });
  const [available, setAvailable] = useState(window.innerWidth);
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const maximum = Math.max(minimumWidth, available - 240);
  function clamp(width: number): number {
    return Math.round(Math.min(maximum, Math.max(minimumWidth, width)));
  }
  const width = clamp(preference ?? Math.min(560, available * 0.44));

  useLayoutEffect(() => {
    const frame = panel.current?.parentElement;
    if (!frame) return;
    function resize() {
      if (frame?.clientWidth) setAvailable(frame.clientWidth);
    }
    resize();
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
    observer?.observe(frame);
    return () => observer?.disconnect();
  }, []);

  useLayoutEffect(() => {
    const frame = panel.current?.parentElement;
    frame?.style.setProperty("--resource-inspector-width", `${width}px`);
    return () => {
      frame?.style.removeProperty("--resource-inspector-width");
    };
  }, [width]);

  function remember(width: number): void {
    setPreference(width);
    try {
      localStorage.setItem(preferenceKey, String(width));
    } catch {
      // The width still applies to this tab.
    }
  }

  return (
    <article
      className="workbench-detail resource-inspector"
      aria-label="资源详情"
      style={{ "--inspector-width": `${width}px` } as CSSProperties}
      ref={panel}
    >
      <div
        className="resource-inspector-resizer"
        role="separator"
        tabIndex={0}
        aria-label="调整右侧栏宽度"
        aria-orientation="vertical"
        aria-controls="resource-inspector-content"
        aria-valuemin={minimumWidth}
        aria-valuemax={maximum}
        aria-valuenow={width}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture?.(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX, width };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.id === event.pointerId)
            setPreference(clamp(start.width + start.x - event.clientX));
        }}
        onPointerUp={(event) => {
          const start = drag.current;
          if (start?.id !== event.pointerId) return;
          drag.current = null;
          remember(clamp(start.width + start.x - event.clientX));
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          remember(clamp(width + (event.key === "ArrowLeft" ? 16 : -16)));
        }}
      />
      <header className="resource-inspector-toolbar">
        <h2>{title}</h2>
        <button
          type="button"
          className="resource-inspector-close"
          aria-label="关闭右侧面板"
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <div className="resource-inspector-body" id="resource-inspector-content">
        {children}
      </div>
    </article>
  );
}
