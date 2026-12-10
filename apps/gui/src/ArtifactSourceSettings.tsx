import React from "react";
import {
  ComputeClientError,
  defaultArtifactSourceId,
  type ArtifactSource,
  type HitchletClient,
} from "@hitchlet/sdk";

const errors: Readonly<Record<string, string>> = {
  registry_auth_required: "仓库要求认证。请检查源凭据和仓库权限。",
  registry_unavailable: "无法读取 Registry 目录。请检查地址、网络和目录权限。",
  access_material_unavailable: "控制器的加密凭据存储不可用。",
  conflict: "源配置刚刚被修改，请重新读取后再保存。",
};

/**
 * Displays and edits the installation's Registry settings.
 * @param props - Source API, write availability and session expiry handler.
 * @returns The Registry configuration and connection check.
 */
export function ArtifactSourceSettings({
  client,
  disabled,
  onUnauthorized,
}: {
  readonly client: HitchletClient["artifactSources"];
  readonly disabled: boolean;
  readonly onUnauthorized: ((error: ComputeClientError) => void) | undefined;
}) {
  const [source, setSource] = React.useState<ArtifactSource | null>();
  const [editing, setEditing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");
  const report = React.useCallback(
    (failure: unknown) => {
      if (failure instanceof ComputeClientError) {
        if (failure.statusCode === 401) onUnauthorized?.(failure);
        setError(errors[failure.code] ?? failure.message);
      } else {
        setError(failure instanceof Error ? failure.message : "操作失败");
      }
    },
    [onUnauthorized],
  );
  const load = React.useCallback(
    () => client.settings(defaultArtifactSourceId),
    [client],
  );

  React.useEffect(() => {
    let active = true;
    void load().then(
      (value) => {
        if (active) setSource(value);
      },
      (failure: unknown) => {
        if (active) report(failure);
      },
    );
    return () => {
      active = false;
    };
  }, [load, report]);

  async function run(operation: () => Promise<string>) {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      setNotice(await operation());
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="artifact-source-settings workbench-section"
      aria-label="制品源设置"
    >
      <h3>Registry 配置</h3>
      {error ? (
        <p className="error-banner" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="notice" role="status">
          {notice}
        </p>
      ) : null}
      {source === undefined && !error ? (
        <p role="status">正在读取制品源…</p>
      ) : null}
      {source === undefined && error ? (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              setSource(await load());
              return "";
            })
          }
        >
          重新读取
        </button>
      ) : null}
      {source !== undefined ? (
        <>
          {source ? (
            <dl className="workbench-facts artifact-source-facts">
              <div>
                <dt>Registry URL</dt>
                <dd>{source.origin}</dd>
              </div>
              <div>
                <dt>访问凭据</dt>
                <dd>{source.hasCredential ? "已配置" : "未配置"}</dd>
              </div>
            </dl>
          ) : null}
          {editing ? (
            <form
              className="source-form"
              aria-label="编辑制品源"
              onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                const origin = String(form.get("origin") ?? "").trim();
                const username = String(form.get("username") ?? "").trim();
                const password = String(form.get("password") ?? "");
                const clearCredential = form.has("clearCredential");
                if (
                  !clearCredential &&
                  Boolean(password) !== Boolean(username)
                ) {
                  setError("请同时填写用户名和密码。");
                  return;
                }
                void run(async () => {
                  try {
                    const saved = await client.save(defaultArtifactSourceId, {
                      version: source?.version ?? 0,
                      origin,
                      ...(clearCredential
                        ? { credential: null }
                        : password
                          ? { credential: { username, password } }
                          : {}),
                    });
                    setSource(saved);
                    setEditing(false);
                    return "已保存制品源。";
                  } catch (failure) {
                    if (
                      failure instanceof ComputeClientError &&
                      failure.code === "conflict"
                    ) {
                      setSource(await load());
                      setEditing(false);
                    }
                    throw failure;
                  }
                });
              }}
            >
              <fieldset disabled={disabled || busy}>
                <label>
                  Registry URL
                  <input
                    name="origin"
                    type="url"
                    required
                    defaultValue={source?.origin ?? ""}
                    placeholder="https://registry.example.com"
                  />
                </label>
                <label>
                  用户名
                  <input name="username" autoComplete="off" />
                </label>
                <label>
                  密码
                  <input
                    name="password"
                    type="password"
                    autoComplete="new-password"
                  />
                </label>
                {source?.hasCredential ? (
                  <label className="source-check">
                    <input name="clearCredential" type="checkbox" />
                    移除已存凭据
                  </label>
                ) : null}
                <div className="source-actions">
                  <button type="submit">保存源</button>
                  <button type="button" onClick={() => setEditing(false)}>
                    取消
                  </button>
                </div>
              </fieldset>
            </form>
          ) : (
            <div className="source-actions">
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => {
                  setNotice("");
                  setError("");
                  setEditing(true);
                }}
              >
                {source ? "编辑源" : "配置 Registry"}
              </button>
              {source ? (
                <button
                  type="button"
                  disabled={disabled || busy}
                  onClick={() =>
                    void run(async () => {
                      const check = await client.check(defaultArtifactSourceId);
                      return check.origin
                        ? "Registry 目录可读取。"
                        : "无法读取 Registry 目录，请检查地址和凭据。";
                    })
                  }
                >
                  {busy ? "正在验证…" : "验证连接"}
                </button>
              ) : null}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
