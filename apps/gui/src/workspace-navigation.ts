import React from "react";
import type { AuthenticatedPrincipal } from "@hitchlet/sdk";
import {
  workspaceRoute,
  type WorkspaceRoute,
  workspaceHref,
} from "./workspace-route.js";

const inventoryScopes = [
  "tickets:read",
  "tickets:write",
  "tickets:revoke",
  "images:read",
  "events:read",
] as const;

/** Synchronize links and back/forward navigation with the active browser entry. */
export function useWorkspaceNavigation() {
  const [route, setRoute] = React.useState(() =>
    workspaceRoute(window.location),
  );
  const [lastTopologyRoute, setLastTopologyRoute] =
    React.useState<WorkspaceRoute | null>(null);
  const navigate = React.useCallback((href: string) => {
    if (window.location.pathname + window.location.search !== href)
      window.history.pushState(null, "", href);
    setRoute(workspaceRoute(window.location));
  }, []);
  const replaceRoute = React.useCallback((href: string) => {
    window.history.replaceState(null, "", href);
    setRoute(workspaceRoute(window.location));
  }, []);
  const finishNewRemoteShortcut = React.useCallback(
    () => replaceRoute(workspaceHref("remote")),
    [replaceRoute],
  );
  React.useEffect(() => {
    const readRoute = () => setRoute(workspaceRoute(window.location));
    window.addEventListener("popstate", readRoute);
    return () => window.removeEventListener("popstate", readRoute);
  }, []);
  return {
    route,
    navigate,
    replaceRoute,
    finishNewRemoteShortcut,
    lastTopologyRoute,
    setLastTopologyRoute,
  };
}

/**
 * Select the visible workspace from the current principal and requested route.
 * @param principal - Signed-in user, if available.
 * @param navigation - Current browser entry and the remembered topology view.
 * @returns Visible workspace and the links appropriate to the active account.
 */
export function useWorkspaceView(
  principal: AuthenticatedPrincipal | null,
  navigation: ReturnType<typeof useWorkspaceNavigation>,
) {
  const { route, replaceRoute, lastTopologyRoute, setLastTopologyRoute } =
    navigation;
  const canManage =
    !!principal && ["admin", "operator", "viewer"].includes(principal.role);
  const fullAdmin =
    principal?.role === "admin" &&
    inventoryScopes.every((scope) => principal.scopes.includes(scope));
  const canReadManagedTickets =
    canManage && principal.scopes.includes("tickets:read");
  const managedTickets =
    route.page === "tickets" && route.managed && canReadManagedTickets;
  const tenantOnly = principal?.role === "consumer";
  const environmentHome = workspaceHref("environments", null, {
    scope: fullAdmin ? "managed" : null,
  });
  const activePage: WorkspaceRoute["page"] =
    route.page === "remote" || route.page === "storage"
      ? route.page
      : tenantOnly
        ? "tickets"
        : route.page === "sources" && !fullAdmin
          ? "environments"
          : route.page;
  const view =
    principal && route.isHome
      ? "landing"
      : activePage === "sources" ||
          activePage === "remote" ||
          activePage === "storage"
        ? activePage
        : route.view === "acquire" &&
            (tenantOnly || route.page === "environments")
          ? "acquire"
          : activePage === "tickets"
            ? managedTickets
              ? "managed-tickets"
              : "tickets"
            : fullAdmin &&
                (route.view === "topology" ||
                  route.view === "maintenance" ||
                  route.view === "artifact-sources" ||
                  (route.managed &&
                    !route.view &&
                    !route.id &&
                    route.environmentFilter === "active"))
              ? "topology"
              : route.view === "maintenance" && canManage
                ? "management"
                : "environments";
  const remoteReturn =
    view === "remote" && fullAdmin ? lastTopologyRoute : null;
  const topologyRoute = view === "topology" ? route : remoteReturn;
  React.useLayoutEffect(() => {
    if (view === "topology") setLastTopologyRoute(route);
    else if (view !== "remote" || !fullAdmin) setLastTopologyRoute(null);
  }, [view, route, fullAdmin, setLastTopologyRoute]);
  const acquireHref = workspaceHref(
    tenantOnly ? "tickets" : "environments",
    null,
    {
      view: "acquire",
    },
  );
  React.useEffect(() => {
    if (!principal) return;
    const ticketsHome = workspaceHref("tickets");
    if (route.isHome) {
      replaceRoute(tenantOnly ? ticketsHome : environmentHome);
      return;
    }
    if (
      !tenantOnly ||
      route.page === "remote" ||
      route.page === "storage" ||
      (route.view === "acquire" && route.networkId !== null)
    )
      return;
    if (route.page === "tickets") {
      if (route.managed) {
        const next = new URL(
          workspaceHref("tickets", route.id, {
            view: route.view,
            phase: route.phase,
            storage: route.composeStorage ? "compose" : null,
          }),
          window.location.origin,
        );
        if (route.checkoutId !== null)
          next.searchParams.set("checkoutId", route.checkoutId);
        replaceRoute(next.pathname + next.search);
      }
      return;
    }
    if (route.view === "acquire") {
      const filters = new URLSearchParams({
        view: "acquire",
        ...(route.checkoutId === null ? {} : { checkoutId: route.checkoutId }),
        ...(route.composeStorage ? { storage: "compose" } : {}),
      });
      replaceRoute(`${ticketsHome}?${filters}`);
    } else replaceRoute(ticketsHome);
  }, [principal, route, tenantOnly, environmentHome, replaceRoute]);

  return {
    canManage,
    fullAdmin,
    canReadManagedTickets,
    managedTickets,
    tenantOnly,
    environmentHome,
    activePage,
    view,
    remoteReturn,
    topologyRoute,
    acquireHref,
  };
}
