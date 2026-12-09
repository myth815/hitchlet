import React from "react";
import {
  ComputeClientError,
  defaultArtifactSourceId,
  type ArtifactSource,
  type ArtifactSourceDisplayCatalogue,
  type HitchletClient,
  type ListedSourceArtifact,
  type PublishArtifact,
  type RegisterArtifact,
} from "@hitchlet/sdk";

type ArtifactClient = HitchletClient["artifactSources"];
type ArtifactKind = ListedSourceArtifact["kind"];
interface SourceProps {
  readonly client: ArtifactClient;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}

const artifactKinds: Readonly<Record<ArtifactKind, string>> = {
  "docker-image": "Docker 镜像",
  "tool-pack": "工具包",
  "vm-template": "VM 模板",
};
const errors: Readonly<Record<string, string>> = {
  registry_auth_required: "仓库要求认证。请检查源凭据和仓库权限。",
  registry_unavailable: "无法连接仓库。请检查源地址和网络。",
  artifact_missing: "找不到这个版本，或当前凭据无权读取。",
  artifact_invalid: "远端清单与制品格式或摘要不一致。",
  artifact_tag_conflict: "这个标签已指向另一份制品，请选新标签。",
  artifact_layer_too_large: "GHCR 单层上限为 10 GB。请选择更小的文件。",
  access_material_unavailable: "控制器的加密凭据存储不可用。",
  conflict: "源配置刚刚被修改，请重新读取后再保存。",
};

function useSourceNotice(onUnauthorized: SourceProps["onUnauthorized"]) {
  const [error, setError] = React.useState("");
  const report = React.useCallback(
    (failure: unknown) => {
      if (failure instanceof ComputeClientError) {
        if (failure.statusCode === 401) onUnauthorized(failure);
        setError(errors[failure.code] ?? failure.message);
      } else {
        setError(failure instanceof Error ? failure.message : "操作失败");
      }
    },
    [onUnauthorized],
  );
  return { error, setError, report };
}

/** Manages the built-in source from the Hitchlet root configuration. */
export function ArtifactSourceSettings({
  client,
  disabled,
  onUnauthorized,
}: SourceProps & { readonly disabled: boolean }) {
  const [source, setSource] = React.useState<ArtifactSource>();
  const [editing, setEditing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const { error, setError, report } = useSourceNotice(onUnauthorized);
  const load = React.useCallback(async () => {
    const found = (await client.list()).sources.find(
      (item) => item.id === defaultArtifactSourceId,
    );
    if (!found) throw new Error("找不到 GHCR 制品源。");
    return found;
  }, [client]);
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
      <h3>制品源</h3>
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
      {!source && !error ? <p role="status">正在读取制品源…</p> : null}
      {!source && error ? (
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
      {source ? (
        <>
          <dl className="workbench-facts artifact-source-facts">
            <div>
              <dt>源站</dt>
              <dd>
                GHCR <small>{source.origin}</small>
              </dd>
            </div>
            <div>
              <dt>私有云缓存</dt>
              <dd>{source.cacheOrigin ?? "未配置"}</dd>
            </div>
            <div>
              <dt>访问凭据</dt>
              <dd>{source.hasCredential ? "已配置" : "未配置"}</dd>
            </div>
          </dl>
          {editing ? (
            <form
              className="source-form"
              aria-label="编辑制品源"
              onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                const password = String(form.get("password") ?? "");
                const username = String(form.get("username") ?? "").trim();
                const clearCredential = form.has("clearCredential");
                if (password && !username && !clearCredential) {
                  setError("请输入 GitHub 用户名。");
                  return;
                }
                void run(async () => {
                  try {
                    const saved = await client.save(defaultArtifactSourceId, {
                      version: source.version,
                      name: source.name,
                      origin: source.origin,
                      cacheOrigin:
                        String(form.get("cacheOrigin") ?? "").trim() || null,
                      ...(clearCredential
                        ? { credential: null }
                        : password
                          ? {
                              credential: {
                                username,
                                password,
                              },
                            }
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
                  NORA 缓存地址
                  <input
                    name="cacheOrigin"
                    type="url"
                    defaultValue={source.cacheOrigin ?? ""}
                    placeholder="https://nora.example.com"
                  />
                </label>
                <label>
                  GitHub 用户名
                  <input name="username" autoComplete="off" />
                </label>
                <label>
                  访问令牌
                  <input
                    name="password"
                    type="password"
                    autoComplete="new-password"
                  />
                </label>
                {source.hasCredential ? (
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
                编辑源
              </button>
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() =>
                  void run(async () => {
                    const check = await client.check(defaultArtifactSourceId);
                    return `GHCR ${check.origin ? "可达" : "不可达"}${check.cache === null ? "" : ` · NORA ${check.cache ? "可达" : "不可达"}`}`;
                  })
                }
              >
                {busy ? "正在验证…" : "验证连接"}
              </button>
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}

function architectureLabel(architecture: string) {
  if (architecture === "amd64") return "x86-64";
  if (architecture === "arm64") return "ARM64";
  return architecture;
}

function displayArtifact(item: ListedSourceArtifact) {
  const version = item.metadata?.version ?? item.reference;
  return {
    ...item,
    name:
      item.metadata?.name ??
      item.repository.split("/").at(-1) ??
      item.repository,
    version: /^sha256:/i.test(version) ? "" : version,
    architectures: item.metadata?.architectures ?? [],
    description: item.metadata?.description ?? "",
  };
}

/** Lists and filters the registered artifacts from the single GHCR source. */
export function ArtifactSourcesWorkspace({
  client,
  onUnauthorized,
}: SourceProps) {
  const [catalogue, setCatalogue] =
    React.useState<ArtifactSourceDisplayCatalogue>();
  const [action, setAction] = React.useState<"register" | "publish" | null>(
    null,
  );
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [query, setQuery] = React.useState("");
  const [kind, setKind] = React.useState("");
  const [architecture, setArchitecture] = React.useState("");
  const { error, setError, report } = useSourceNotice(onUnauthorized);
  React.useEffect(() => {
    let active = true;
    void client.listForDisplay().then(
      (value) => {
        if (active) setCatalogue(value);
      },
      (failure: unknown) => {
        if (active) report(failure);
      },
    );
    return () => {
      active = false;
    };
  }, [client, report]);

  const artifacts = (catalogue?.artifacts ?? [])
    .filter((item) => item.sourceId === defaultArtifactSourceId)
    .map(displayArtifact);
  const architectures = [
    ...new Set(artifacts.flatMap((item) => item.architectures)),
  ].sort();
  const terms = query
    .normalize("NFKC")
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  const filtered = artifacts.filter((item) => {
    if (kind && item.kind !== kind) return false;
    if (architecture && !item.architectures.includes(architecture))
      return false;
    const text = [
      item.name,
      artifactKinds[item.kind],
      item.version,
      item.description,
      ...item.architectures,
      ...item.architectures.map(architectureLabel),
    ]
      .join(" ")
      .normalize("NFKC")
      .toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });

  async function submit(operation?: () => Promise<unknown>, message = "") {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await operation?.();
      setAction(null);
      setNotice(message);
      setCatalogue(await client.listForDisplay());
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel sources-workspace" aria-label="制品管理">
      <div className="artifact-toolbar">
        <div className="artifact-filters" role="search" aria-label="筛选制品">
          <input
            type="search"
            aria-label="搜索制品"
            placeholder="搜索名称、版本或说明"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <select
            aria-label="筛选制品类型"
            value={kind}
            onChange={(event) => setKind(event.currentTarget.value)}
          >
            <option value="">全部类型</option>
            {Object.entries(artifactKinds).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="筛选架构"
            value={architecture}
            onChange={(event) => setArchitecture(event.currentTarget.value)}
          >
            <option value="">全部架构</option>
            {architectures.map((id) => (
              <option key={id} value={id}>
                {architectureLabel(id)}
              </option>
            ))}
          </select>
        </div>
        <div className="source-actions">
          <button
            type="button"
            aria-pressed={action === "register"}
            disabled={busy || !catalogue}
            onClick={() => setAction(action === "register" ? null : "register")}
          >
            登记已有制品
          </button>
          <button
            type="button"
            className="artifact-publish"
            aria-pressed={action === "publish"}
            disabled={busy || !catalogue}
            onClick={() => setAction(action === "publish" ? null : "publish")}
          >
            上传发布
          </button>
        </div>
      </div>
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
      {!catalogue && !error ? <p role="status">正在读取制品…</p> : null}
      {!catalogue && error ? (
        <button type="button" disabled={busy} onClick={() => void submit()}>
          重新读取
        </button>
      ) : null}
      {action === "register" ? (
        <RegisterForm
          busy={busy}
          onSubmit={(input) =>
            void submit(
              () => client.register(defaultArtifactSourceId, input),
              "已登记制品。",
            )
          }
        />
      ) : null}
      {action === "publish" ? (
        <PublishForm
          busy={busy}
          onSubmit={(input, file) =>
            void submit(
              () => client.publish(defaultArtifactSourceId, input, file),
              "已发布制品。",
            )
          }
        />
      ) : null}
      {catalogue ? (
        <div className="artifact-table-scroll">
          <table className="artifact-table" aria-label="已登记制品">
            <thead>
              <tr>
                <th scope="col">名称</th>
                <th scope="col">制品类型</th>
                <th scope="col">版本</th>
                <th scope="col">架构</th>
                <th scope="col">说明</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => (
                <tr key={`${item.repository}@${item.digest}`}>
                  <th scope="row">{item.name}</th>
                  <td>{artifactKinds[item.kind]}</td>
                  <td>{item.version || "—"}</td>
                  <td>
                    {item.architectures.map(architectureLabel).join("、") ||
                      "—"}
                  </td>
                  <td>{item.description || "—"}</td>
                </tr>
              ))}
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={5} className="artifact-empty">
                    {artifacts.length ? "没有匹配的制品。" : "暂无已登记制品。"}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function RegisterForm({
  busy,
  onSubmit,
}: {
  readonly busy: boolean;
  readonly onSubmit: (input: RegisterArtifact) => void;
}) {
  return (
    <form
      className="source-form"
      aria-label="登记已有制品"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const selected = form.get("kind");
        const kind =
          selected === "tool-pack" || selected === "vm-template"
            ? selected
            : "docker-image";
        onSubmit({
          kind,
          repository: String(form.get("repository")).trim(),
          reference: String(form.get("reference")).trim(),
        });
      }}
    >
      <fieldset disabled={busy}>
        <label>
          制品类型
          <select name="kind">
            {Object.entries(artifactKinds).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          仓库路径
          <input name="repository" required placeholder="myth815/example" />
        </label>
        <label>
          标签或 digest
          <input name="reference" required placeholder="1.0.0" />
        </label>
        <button type="submit">{busy ? "正在登记…" : "验证并登记"}</button>
      </fieldset>
    </form>
  );
}

function PublishForm({
  busy,
  onSubmit,
}: {
  readonly busy: boolean;
  readonly onSubmit: (input: PublishArtifact, file: File) => void;
}) {
  return (
    <form
      className="source-form"
      aria-label="上传发布"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const file = form.get("file");
        if (!(file instanceof File) || file.size === 0) return;
        const tag = String(form.get("tag")).trim();
        const description = String(form.get("description") ?? "").trim();
        onSubmit(
          {
            kind:
              form.get("kind") === "vm-template" ? "vm-template" : "tool-pack",
            repository: String(form.get("repository")).trim(),
            tag,
            fileName: file.name,
            declaration: {
              name: String(form.get("name")),
              version: tag,
              architecture:
                form.get("architecture") === "arm64" ? "arm64" : "amd64",
              ...(description ? { description } : {}),
            },
          },
          file,
        );
      }}
    >
      <fieldset disabled={busy}>
        <label>
          制品类型
          <select name="kind">
            <option value="tool-pack">工具包</option>
            <option value="vm-template">VM 模板</option>
          </select>
        </label>
        <label>
          仓库路径
          <input
            name="repository"
            required
            placeholder="myth815/hitchlet-tool-pack"
          />
        </label>
        <label>
          版本标签
          <input name="tag" required placeholder="1.0.0" />
        </label>
        <label>
          制品名称
          <input name="name" maxLength={100} required />
        </label>
        <label>
          架构
          <select name="architecture">
            <option value="amd64">x86-64</option>
            <option value="arm64">ARM64</option>
          </select>
        </label>
        <label>
          说明
          <input name="description" maxLength={1600} />
        </label>
        <label>
          包文件
          <input
            name="file"
            type="file"
            accept=".ext4,.vhdx,.vhd,.qcow2,.raw,.img"
            required
          />
        </label>
        <button type="submit">{busy ? "正在发布…" : "发布到 GHCR"}</button>
      </fieldset>
    </form>
  );
}
