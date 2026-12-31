import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import "./console-theme.css";
import type { WorkspaceRoute } from "./workspace-route.js";

/** Hitchlet's primary navigation destinations. */
export type ConsolePage = WorkspaceRoute["page"];

/** Console palette selection. */
type Theme = "light" | "dark";

/** Inputs for the console frame. */
interface ConsoleShellProps {
  /** Current primary page, including its detail views. */
  active: ConsolePage;
  /** Destination of the environment tab for roles with a standalone view. */
  environmentHref?: string;
  /** Lets administrators open the source catalogue. */
  showSources?: boolean;
  /** Performs in-page navigation for an unmodified link click. */
  onNavigate: (href: string) => void;
  /** Display name of the current principal. */
  account?: string;
  /** Logs out the current principal. */
  onLogout?: () => void;
  /** Whether the navigation destinations are available. */
  showNavigation?: boolean;
  /** Main page content. */
  children: ReactNode;
}

const themeKey = "hitchlet.console.theme";
const colorSchemeQuery = "(prefers-color-scheme: dark)";

/**
 * Reads the last explicit theme preference.
 * @returns A preference if browser storage is available and contains a valid theme.
 */
function readPreference(): Theme | null {
  try {
    const value = window.localStorage.getItem(themeKey);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Determines the system theme, defaulting to a light canvas.
 * @returns The theme selected by the current system preference.
 */
function systemTheme(): Theme {
  return window.matchMedia?.(colorSchemeQuery).matches ? "dark" : "light";
}

/** Applies the console's stored or system theme before rendering its first view. */
export function applyInitialTheme(): void {
  document.documentElement.dataset.hitchletTheme =
    readPreference() ?? systemTheme();
}

/**
 * Follows platform appearance until the user chooses a console theme.
 * @returns The current theme and its toggle action.
 */
function useConsoleTheme(): { theme: Theme; toggleTheme: () => void } {
  const [theme, setTheme] = useState<Theme>(
    () => readPreference() ?? systemTheme(),
  );
  const followSystem = useRef(readPreference() === null);

  useEffect(() => {
    document.documentElement.dataset.hitchletTheme = theme;
  }, [theme]);

  useEffect(() => {
    const media = window.matchMedia?.(colorSchemeQuery);
    function onSystemChange(event: MediaQueryListEvent): void {
      if (followSystem.current) setTheme(event.matches ? "dark" : "light");
    }
    media?.addEventListener("change", onSystemChange);
    return () => media?.removeEventListener("change", onSystemChange);
  }, []);

  function toggleTheme(): void {
    const next = theme === "light" ? "dark" : "light";
    followSystem.current = false;
    document.documentElement.dataset.hitchletTheme = next;
    setTheme(next);
    try {
      window.localStorage.setItem(themeKey, next);
    } catch {
      // The selected theme remains active for the current page.
    }
  }

  return { theme, toggleTheme };
}

/**
 * Provides the shared navigation, appearance settings and workspace container.
 * @param props - Current navigation, account commands and main page content.
 * @returns The Hitchlet console frame.
 */
export function ConsoleShell({
  active,
  environmentHref,
  showSources,
  onNavigate,
  account,
  onLogout,
  showNavigation = true,
  children,
}: ConsoleShellProps): ReactNode {
  const { theme, toggleTheme } = useConsoleTheme();
  const ticketLabel = environmentHref ? "Ticket" : "我的 Ticket";
  const themeLabel = theme === "light" ? "切换到暗色" : "切换到亮色";
  const initial =
    Array.from(account?.trim() ?? "")[0]?.toLocaleUpperCase() ?? "?";

  function navigate(event: MouseEvent<HTMLAnchorElement>): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    ) {
      return;
    }
    event.preventDefault();
    onNavigate(event.currentTarget.pathname + event.currentTarget.search);
  }

  return (
    <div className="hitchlet-console" data-view={active}>
      <aside className="hitchlet-rail">
        {showNavigation ? (
          <nav aria-label="主导航">
            {environmentHref ? (
              <a
                className="hitchlet-rail-action"
                href={environmentHref}
                onClick={navigate}
                aria-current={active === "environments" ? "page" : undefined}
                title="环境"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m12 3 9 5-9 5-9-5 9-5Z" />
                  <path d="m3 12 9 5 9-5M3 16l9 5 9-5" />
                </svg>
                <span>环境</span>
              </a>
            ) : null}
            <a
              className="hitchlet-rail-action"
              href="/tickets"
              onClick={navigate}
              aria-current={active === "tickets" ? "page" : undefined}
              title={ticketLabel}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 6h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4V8a2 2 0 0 1 2-2Z" />
                <path d="M14 8.5h.01m0 3.5h.01m0 3.5h.01" />
              </svg>
              <span>{ticketLabel}</span>
            </a>
            <a
              className="hitchlet-rail-action"
              href="/storage"
              onClick={navigate}
              aria-current={active === "storage" ? "page" : undefined}
              title="我的存储"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="4" y="4" width="16" height="7" rx="2" />
                <rect x="4" y="13" width="16" height="7" rx="2" />
                <path d="M7.5 7.5h.01m0 9h.01M11 7.5h5m-5 9h5" />
              </svg>
              <span>我的存储</span>
            </a>
            <a
              className="hitchlet-rail-action"
              href="/remote"
              onClick={navigate}
              aria-current={active === "remote" ? "page" : undefined}
              title="远程"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="3" y="4" width="18" height="13" rx="2" />
                <path d="m8 8 2.5 2.5L8 13m5.5 0H16m-4 4v3m-4 0h8" />
              </svg>
              <span>远程</span>
            </a>
            {showSources ? (
              <a
                className="hitchlet-rail-action"
                href="/sources"
                onClick={navigate}
                aria-current={active === "sources" ? "page" : undefined}
                title="源管理"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <ellipse cx="12" cy="5" rx="8" ry="3" />
                  <path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0" />
                </svg>
                <span>源管理</span>
              </a>
            ) : null}
          </nav>
        ) : (
          <div />
        )}

        <div className="hitchlet-rail-controls">
          <button
            className="hitchlet-rail-action"
            type="button"
            onClick={toggleTheme}
            aria-label={themeLabel}
            title={themeLabel}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              {theme === "dark" ? (
                <>
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11 1.5 1.5M5 19l1.5-1.5m11-11L19 5" />
                </>
              ) : (
                <path d="M20.7 14.5A8.7 8.7 0 0 1 9.5 3.3a8 8 0 1 0 11.2 11.2Z" />
              )}
            </svg>
          </button>
          {account ? (
            <details className="hitchlet-account">
              <summary
                className="hitchlet-rail-action"
                aria-label={`账户 ${account}`}
                title={account}
              >
                <span className="hitchlet-avatar" aria-hidden="true">
                  {initial}
                </span>
              </summary>
              <div className="hitchlet-account-menu">
                <p>{account}</p>
                {onLogout ? (
                  <button type="button" onClick={onLogout}>
                    退出
                  </button>
                ) : null}
              </div>
            </details>
          ) : null}
        </div>
      </aside>
      <div className="hitchlet-console-content">{children}</div>
    </div>
  );
}
