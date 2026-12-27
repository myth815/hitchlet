import React from "react";
import {
  ComputeClientError,
  HitchletClient,
  type AuthenticatedPrincipal,
} from "@hitchlet/sdk";
import type { Navigate } from "./workspace-route.js";

export const makeClient = () =>
  new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => csrfCookie() },
  });

function csrfCookie() {
  const part = document.cookie
    .split(";")
    .map((value) => value.trim())
    .find((value) => value.startsWith("hitchlet_csrf="));
  return part ? decodeURIComponent(part.slice("hitchlet_csrf=".length)) : "";
}

const logoutPendingKey = "hitchlet.session.logout.pending";
const signInTargetKey = "hitchlet.session.signin.target";

function signInTarget() {
  const current = new URL(window.location.href);
  const recovering = current.searchParams.has("signIn");
  current.searchParams.delete("signIn");
  if (recovering) {
    try {
      const original = window.sessionStorage.getItem(signInTargetKey);
      if (original) return original;
    } catch {
      // An explicit retry still works when browser storage is disabled.
    }
  }
  return current.pathname + current.search + current.hash;
}

function beginSignIn(target: string, replace: Navigate): boolean {
  if (new URL(window.location.href).searchParams.has("signIn")) return false;
  try {
    if (window.sessionStorage.getItem(signInTargetKey) !== null) return false;
    window.sessionStorage.setItem(signInTargetKey, target);
  } catch {
    // Automatic navigation needs a guard that survives the round trip.
    return false;
  }
  replace(signInHref(target));
  return true;
}

function signInHref(target: string) {
  return "/v1/auth/login?" + new URLSearchParams({ returnTo: target });
}

/** Reads which account requested a logout that has not been confirmed. */
function readLogoutPending(): string | null {
  try {
    return window.sessionStorage.getItem(logoutPendingKey);
  } catch {
    return null;
  }
}

/** Remembers the account only, so reloading cannot silently reopen its workspace. */
function rememberLogoutPending(consumerId: string | null): void {
  try {
    if (consumerId) window.sessionStorage.setItem(logoutPendingKey, consumerId);
    else window.sessionStorage.removeItem(logoutPendingKey);
  } catch {
    // The current page still requires confirmation if session storage is unavailable.
  }
}

export function errorText(error: unknown) {
  if (error instanceof ComputeClientError) {
    if (error.statusCode === 401) return "会话已过期，请重新登录。";
    if (error.code === "NETWORK_RESULT_UNKNOWN")
      return error.recovery.idempotencyKey
        ? "连接中断，操作结果尚未确认。请在待恢复操作中检查并恢复原请求。"
        : "连接中断，当前状态未知。请检查连接后重试读取。";
    if (error.code === "HTTP_ERROR")
      return "服务连接不可用，请检查控制器地址与连接后重试。";
    const action = (
      {
        WAIT_TIMEOUT: "等待超时只停止本地等待，Ticket 未被自动取消。",
        LEASE_VERSION_CONFLICT: "租约版本已变化，请刷新详情后再操作。",
        NOT_AUTHORIZED: "当前身份没有执行此操作的权限。",
        QUOTA_EXCEEDED: "申请超出当前配额，请调整资源或联系管理员。",
        NO_CAPACITY: "当前没有满足合同的容量，Ticket 可能继续排队。",
        ALREADY_CLAIMED: "此租约已接用，不能再次首次接用。",
        PREPARED_COMMAND_SAVE_FAILED:
          error.cause instanceof Error
            ? `${error.cause.message} 请恢复或确认旧请求结果后重试。`
            : "原请求未能保存，因此 SDK 没有发送它。请允许此站点使用会话存储后重试。",
        RENEWAL_PENDING: "续租仍在裁决中；原租期仍是唯一确认有效的截止时间。",
      } as Record<string, string>
    )[error.code];
    return `${error.message}（${error.code}）${action ? ` ${action}` : ""}`;
  }
  return error instanceof Error ? error.message : "请求失败，请稍后重试。";
}

/**
 * Owns the authenticated browser session, including cross-tab changes and
 * unconfirmed logout. Invalidates stale callbacks before clearing the workspace.
 * @param client - Same-origin client with cookie authentication.
 * @param replaceRoute - Replace the current browser history entry.
 * @param resetWorkspace - Drop state belonging to the previous principal.
 * @param replaceSignIn - Replace the current document with the same-origin login entry.
 * @returns Session identity, lifecycle commands and current feedback.
 */
export function useBrowserSession(
  client: HitchletClient,
  replaceRoute: Navigate,
  resetWorkspace: () => void,
  replaceSignIn: Navigate = replaceWithSignIn,
) {
  const [principal, setPrincipal] =
    React.useState<AuthenticatedPrincipal | null>(null);
  const [sessionReady, setSessionReady] = React.useState(false);
  const [signingIn, setSigningIn] = React.useState(false);
  const logoutOwner = React.useRef(readLogoutPending());
  const [logoutStatus, setLogoutStatus] = React.useState<
    "idle" | "pending" | "unconfirmed"
  >(() => (logoutOwner.current ? "unconfirmed" : "idle"));
  const logoutStatusRef = React.useRef(logoutStatus);
  logoutStatusRef.current = logoutStatus;
  const authRequest = React.useRef<"logout" | null>(null);
  const sessionCookie = React.useRef<string | null>(null);
  const [notice, setNotice] = React.useState(() =>
    new URL(window.location.href).searchParams.get("signIn") === "signed-out"
      ? "已退出会话。"
      : "",
  );
  const [error, setError] = React.useState(() => {
    const status = new URL(window.location.href).searchParams.get("signIn");
    if (status === "forbidden") return "此账号未关联 Hitchlet 用户。";
    if (status === "unavailable") return "登录服务暂不可用，请重试。";
    if (status === "failed") return "登录未完成，请重试。";
    return "";
  });
  const principalRef = React.useRef(principal);
  const sessionEpoch = React.useRef(0);
  principalRef.current = principal;
  const clearSession = React.useCallback(() => {
    sessionEpoch.current += 1;
    principalRef.current = null;
    setPrincipal(null);
    resetWorkspace();
    setNotice("");
    setError("");
  }, [resetWorkspace]);
  const expireSession = React.useCallback(() => {
    clearSession();
    setNotice("会话已失效，请重新登录。");
  }, [clearSession]);
  const captureError = React.useCallback(
    (e: unknown) => {
      if (e instanceof ComputeClientError && e.statusCode === 401) {
        expireSession();
        return;
      }
      setError(errorText(e));
    },
    [expireSession],
  );
  React.useEffect(() => {
    let active = true;

    async function restoreSession(initial: boolean): Promise<void> {
      if (authRequest.current || logoutStatusRef.current !== "idle") {
        if (initial) setSessionReady(true);
        return;
      }
      const marker = csrfCookie();
      if (!initial && marker === sessionCookie.current) return;
      sessionCookie.current = marker;
      if (!initial) {
        clearSession();
        replaceRoute("/");
        setSessionReady(false);
      }
      const epoch = sessionEpoch.current;
      try {
        const authenticated = await client.session.me();
        if (
          active &&
          epoch === sessionEpoch.current &&
          marker === csrfCookie()
        ) {
          try {
            window.sessionStorage.removeItem(signInTargetKey);
          } catch {
            // Session identity comes from the Controller, even without storage.
          }
          setSigningIn(false);
          setPrincipal(authenticated);
        }
      } catch (error) {
        if (
          active &&
          epoch === sessionEpoch.current &&
          marker === csrfCookie()
        ) {
          if (error instanceof ComputeClientError && error.statusCode === 401) {
            if (initial && beginSignIn(signInTarget(), replaceSignIn))
              setSigningIn(true);
          } else {
            sessionCookie.current = null;
            setError(errorText(error));
          }
        }
      } finally {
        if (active && epoch === sessionEpoch.current) {
          if (marker === csrfCookie()) setSessionReady(true);
          else void restoreSession(false);
        }
      }
    }

    function syncSharedSession(): void {
      void restoreSession(false);
    }

    void restoreSession(true);
    window.addEventListener("focus", syncSharedSession);
    function restorePage(event: PageTransitionEvent): void {
      if (event.persisted) setSigningIn(false);
      syncSharedSession();
    }

    window.addEventListener("pageshow", restorePage);
    return () => {
      active = false;
      window.removeEventListener("focus", syncSharedSession);
      window.removeEventListener("pageshow", restorePage);
    };
  }, [client, clearSession, replaceRoute, replaceSignIn]);

  async function logout(): Promise<void> {
    if (authRequest.current) return;
    const retry = logoutStatusRef.current === "unconfirmed";
    const owner = logoutOwner.current ?? principalRef.current?.consumerId;
    if (!owner) return;
    const previousMarker = sessionCookie.current;
    authRequest.current = "logout";
    logoutOwner.current = owner;
    rememberLogoutPending(owner);
    setLogoutStatus("pending");
    clearSession();
    replaceRoute("/");
    let replacement: AuthenticatedPrincipal | null = null;
    try {
      if (retry) {
        const marker = csrfCookie();
        const current = await client.session.me();
        if (marker !== csrfCookie()) {
          setLogoutStatus("unconfirmed");
          return;
        }
        if (
          current.consumerId !== owner ||
          (previousMarker !== null && marker !== previousMarker)
        )
          replacement = current;
      }
      if (!replacement) await client.session.logout();
    } catch (error) {
      if (!(error instanceof ComputeClientError && error.statusCode === 401)) {
        setLogoutStatus("unconfirmed");
        return;
      }
    } finally {
      authRequest.current = null;
    }
    sessionCookie.current = csrfCookie();
    logoutOwner.current = null;
    rememberLogoutPending(null);
    setLogoutStatus("idle");
    if (replacement) {
      setPrincipal(replacement);
      setNotice("浏览器已切换账号，已加载当前会话。");
    } else {
      replaceRoute("/?signIn=signed-out");
      setNotice("已退出会话。现有 Ticket 和租约不会因此自动取消或释放。");
    }
  }

  return {
    principal,
    principalRef,
    sessionEpoch,
    sessionReady,
    signingIn,
    loginHref: signInHref(signInTarget()),
    logoutStatus,
    logout,
    error,
    setError,
    notice,
    setNotice,
    captureError,
  };
}

function replaceWithSignIn(href: string): void {
  window.location.replace(href);
}
