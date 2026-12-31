import type { MouseEvent } from "react";
import {
  DesktopPackSchema,
  type DesktopPack,
  type TicketState,
} from "@hitchlet/sdk";

const phases: readonly TicketState[] = [
  "queued",
  "reserved",
  "provisioning",
  "ready",
  "releasing",
  "released",
];

export type Navigate = (href: string) => void;
export type RemoteAutoConnect = "reuse" | "new" | null;

export interface WorkspaceRoute {
  readonly href: string;
  readonly page: "environments" | "tickets" | "storage" | "sources" | "remote";
  readonly isHome: boolean;
  readonly networkId: string | null;
  readonly checkoutId: string | null;
  readonly composeStorage: boolean;
  readonly operationId: string | null;
  readonly storageVersionId: string | null;
  readonly storageVersionCursor: string | null;
  readonly id: string | null;
  readonly view: string | null;
  readonly remoteTarget: string | null;
  readonly remoteProtocol: string | null;
  readonly remoteDesktop: DesktopPack | null;
  readonly remoteAutoConnect: RemoteAutoConnect;
  readonly resourceKey: string | null;
  readonly nodeId: string | null;
  readonly requestedKind: "container" | "vm" | null;
  readonly allocationId: string | null;
  readonly consumerId: string | null;
  readonly imageVersionId: string | null;
  readonly phase: TicketState | "";
  readonly cursor: string | null;
  readonly managed: boolean;
  readonly environmentFilter: "active" | "all" | "vm" | "container";
}

/** Read the current resource selection and list filters from the browser URL. */
export function workspaceRoute(
  location: Pick<Location, "pathname" | "search">,
): WorkspaceRoute {
  const [, base, rawId] = location.pathname.split("/");
  const params = new URLSearchParams(location.search);
  const ids = params.getAll("networkId");
  const networkId = ids.length > 1 ? "" : (ids[0] ?? null);
  const checkoutIds = params.getAll("checkoutId");
  const show = params.get("show");
  const connect = base === "remote" ? params.get("connect") : null;
  const kind = params.get("kind");
  const phase = phases.find((value) => value === params.get("phase")) ?? "";
  let id: string | null = null;
  try {
    if (
      (base === "environments" || base === "tickets" || base === "storage") &&
      rawId
    )
      id = decodeURIComponent(rawId);
  } catch {
    // Leave the list usable for malformed encodings.
  }
  return {
    href: location.pathname + location.search,
    page:
      base === "tickets" ||
      base === "storage" ||
      base === "sources" ||
      base === "remote"
        ? base
        : "environments",
    isHome: location.pathname === "/" && networkId === null,
    networkId,
    checkoutId: checkoutIds.length > 1 ? "" : (checkoutIds[0] ?? null),
    composeStorage: params.get("storage") === "compose",
    operationId: base === "storage" ? params.get("operationId") : null,
    storageVersionId: base === "storage" ? params.get("versionId") : null,
    storageVersionCursor:
      base === "storage" ? params.get("versionCursor") : null,
    id,
    view: networkId !== null && !id ? "acquire" : params.get("view"),
    remoteTarget: base === "remote" ? params.get("target") : null,
    remoteProtocol: base === "remote" ? params.get("protocol") : null,
    remoteDesktop:
      base === "remote" && params.get("protocol") === "vnc"
        ? (DesktopPackSchema.safeParse(params.get("desktop")).data ?? null)
        : null,
    remoteAutoConnect:
      connect === "new" ? "new" : connect === "1" ? "reuse" : null,
    resourceKey: params.get("resource"),
    nodeId: params.get("nodeId"),
    requestedKind: kind === "container" || kind === "vm" ? kind : null,
    allocationId: params.get("allocationId"),
    consumerId: params.get("consumerId"),
    imageVersionId: params.get("imageVersionId"),
    phase,
    cursor: params.get("cursor"),
    managed: params.get("scope") === "managed",
    environmentFilter:
      show === "all" || show === "vm" || show === "container" ? show : "active",
  };
}

/** Build a shareable path using a resource ID and explicitly chosen filters. */
export function workspaceHref(
  page: WorkspaceRoute["page"],
  id: string | null = null,
  filters: Readonly<Record<string, string | null>> = {},
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters))
    if (value) query.set(key, value);
  const suffix = query.size ? `?${query}` : "";
  return `/${page}${id ? `/${encodeURIComponent(id)}` : ""}${suffix}`;
}

/** Keep ordinary anchor behavior for modified clicks and new tabs. */
export function followWorkspaceLink(
  event: MouseEvent<HTMLAnchorElement>,
  navigate: Navigate,
): void {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  navigate(event.currentTarget.pathname + event.currentTarget.search);
}
