import React from "react";
import {
  ComputeClientError,
  defaultArtifactSourceId,
  type ArtifactSource,
  type ArtifactSourceDisplayCatalogue,
  type HitchletClient,
  type ListedSourceArtifact,
  type PublishArtifact,
} from "@hitchlet/sdk";
import { ArchitectureBadge, architectureLabel } from "./ArchitectureBadge.js";
import { ResourcePlatformIcon } from "./ResourcePlatformIcon.js";
import { ResourceInspector, WorkbenchSections } from "./ResourceInspector.js";
import { useArtifactSourceError } from "./artifact-source-errors.js";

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
interface ArtifactPlatform {
  readonly os: string;
  readonly architecture: string;
}

function platformLabel(os: string): string {
  return { linux: "Linux", windows: "Windows", darwin: "macOS" }[os] ?? os;
}

interface ArtifactRow {
  readonly key: string;
  readonly name: string;
  readonly kind: ArtifactKind;
  readonly version: string;
  readonly download?: string;
  readonly toolDisk?: {
    repository: string;
    manifestDigest: string;
    diskDigest: string;
  };
  readonly platforms: Map<string, ArtifactPlatform>;
  readonly descriptions: Set<string>;
}

function displayArtifacts(
  items: readonly ListedSourceArtifact[],
  client: ArtifactClient,
): ArtifactRow[] {
  const rows = new Map<string, ArtifactRow>();
  for (const item of items) {
    if (item.sourceId !== defaultArtifactSourceId) continue;
    const name =
      item.metadata?.name ??
      item.repository.split("/").at(-1) ??
      item.repository;
    const declaredVersion = item.metadata?.version ?? item.reference;
    const version = /^sha256:/i.test(declaredVersion) ? "" : declaredVersion;
    const key = JSON.stringify([
      item.repository,
      item.kind,
      name,
      version || item.reference,
      // A template download or Windows disk prewarm addresses a single manifest.
      item.kind === "vm-template" || item.windowsToolDiskDigest
        ? item.digest
        : null,
    ]);
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        name,
        kind: item.kind,
        version,
        ...(item.kind === "vm-template" && item.templateFileName
          ? {
              download: client.templateDownloadPath(item.sourceId, {
                repository: item.repository,
                digest: item.digest,
              }),
            }
          : {}),
        ...(item.windowsToolDiskDigest
          ? {
              toolDisk: {
                repository: item.repository,
                manifestDigest: item.digest,
                diskDigest: item.windowsToolDiskDigest,
              },
            }
          : {}),
        platforms: new Map(),
        descriptions: new Set(),
      };
      rows.set(key, row);
    }
    for (const platform of item.metadata?.platforms ?? []) {
      row.platforms.set(
        JSON.stringify([platform.os, platform.architecture]),
        platform,
      );
    }
    for (const architecture of item.metadata?.architectures ?? []) {
      if (
        !item.metadata?.platforms?.some(
          (platform) => platform.architecture === architecture,
        )
      )
        row.platforms.set(JSON.stringify(["", architecture]), {
          os: "",
          architecture,
        });
    }
    if (item.metadata?.description)
      row.descriptions.add(item.metadata.description);
  }
  return [...rows.values()];
}

/** Lists and filters the artifacts currently published to the release registry. */
export function ArtifactSourcesWorkspace({
  client,
  onUnauthorized,
}: SourceProps) {
  const [catalogue, setCatalogue] =
    React.useState<ArtifactSourceDisplayCatalogue>();
  const [publishing, setPublishing] = React.useState<ArtifactSource>();
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [query, setQuery] = React.useState("");
  const [os, setOs] = React.useState("");
  const [architecture, setArchitecture] = React.useState("");
  const publishButton = React.useRef<HTMLButtonElement>(null);
  const { error, setError, report } = useArtifactSourceError(onUnauthorized);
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

  const artifacts = displayArtifacts(catalogue?.artifacts ?? [], client);
  const platforms = artifacts.flatMap((item) => [...item.platforms.values()]);
  const systems = [
    ...new Set(platforms.map((platform) => platform.os).filter(Boolean)),
  ].sort();
  const architectures = [
    ...new Set(
      platforms
        .filter((platform) => !os || platform.os === os)
        .map((platform) => platform.architecture),
    ),
  ].sort();
  const terms = query
    .normalize("NFKC")
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  const matches = artifacts.filter((item) => {
    const variants = [...item.platforms.values()];
    if (
      (os || architecture) &&
      !variants.some(
        (platform) =>
          (!os || platform.os === os) &&
          (!architecture || platform.architecture === architecture),
      )
    )
      return false;
    const text = [
      item.name,
      artifactKinds[item.kind],
      item.version,
      ...item.descriptions,
      ...variants.flatMap((platform) => [
        platform.os,
        platformLabel(platform.os),
        platform.architecture,
        architectureLabel(platform.architecture),
      ]),
    ]
      .join(" ")
      .normalize("NFKC")
      .toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const types = [
    { id: "all", label: "全部类型" },
    ...Object.entries(artifactKinds).map(([id, label]) => ({ id, label })),
  ];

  async function submit(operation?: () => Promise<unknown>, message = "") {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      if (operation) {
        await operation();
        setPublishing(undefined);
        setNotice(message);
      }
      try {
        setCatalogue(await client.listForDisplay());
      } catch (failure) {
        setCatalogue(undefined);
        throw failure;
      }
    } catch (failure) {
      if (
        operation &&
        failure instanceof ComputeClientError &&
        failure.code === "conflict"
      ) {
        setError("Registry 配置已变更。请关闭发布栏、刷新制品，再重新发布。");
      } else {
        report(failure);
      }
    } finally {
      setBusy(false);
    }
  }

  const source = catalogue?.sources.find(
    (item) => item.id === defaultArtifactSourceId,
  );
  const errorBanner = error ? (
    <p className="error-banner" role="alert">
      {error}
    </p>
  ) : null;
  return (
    <section
      className="sources-workspace"
      data-inspector-open={Boolean(publishing)}
      aria-label="制品管理"
    >
      <div className="artifact-content">
        <header className="workbench-header">
          <h1 className="workbench-title">源管理</h1>
        </header>
        <div className="workbench-detail artifact-list">
          {!publishing ? errorBanner : null}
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
          {catalogue && !source ? (
            <p>请在 Hitchlet 根节点的配置中设置制品 Registry。</p>
          ) : null}
          {source ? (
            <WorkbenchSections
              label="制品类型"
              initial="all"
              controls={
                <div
                  className="artifact-filters"
                  role="search"
                  aria-label="筛选制品"
                >
                  <select
                    aria-label="筛选操作系统"
                    value={os}
                    onChange={(event) => {
                      const selected = event.currentTarget.value;
                      setOs(selected);
                      if (
                        selected &&
                        !platforms.some(
                          (platform) =>
                            platform.os === selected &&
                            platform.architecture === architecture,
                        )
                      )
                        setArchitecture("");
                    }}
                  >
                    <option value="">全部系统</option>
                    {systems.map((id) => (
                      <option key={id} value={id}>
                        {platformLabel(id)}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="筛选架构"
                    value={architecture}
                    onChange={(event) =>
                      setArchitecture(event.currentTarget.value)
                    }
                  >
                    <option value="">全部架构</option>
                    {architectures.map((id) => (
                      <option key={id} value={id}>
                        {architectureLabel(id)}
                      </option>
                    ))}
                  </select>
                  <input
                    type="search"
                    aria-label="搜索制品"
                    placeholder="搜索名称、版本或说明"
                    value={query}
                    onChange={(event) => setQuery(event.currentTarget.value)}
                  />
                </div>
              }
              sections={types.map(({ id, label }) => ({
                id,
                label,
                content: (
                  <ArtifactTable
                    origin={source?.origin}
                    items={
                      id === "all"
                        ? matches
                        : matches.filter((item) => item.kind === id)
                    }
                    empty={
                      artifacts.length
                        ? "没有匹配的制品。"
                        : "Registry 暂无已发布制品。"
                    }
                  />
                ),
              }))}
            />
          ) : null}
          <footer className="workbench-actions artifact-actions">
            <button
              type="button"
              ref={publishButton}
              className="primary-button"
              aria-expanded={Boolean(publishing)}
              disabled={busy || !source}
              onClick={() => {
                setError("");
                setNotice("");
                setPublishing((open) => (open ? undefined : source));
              }}
            >
              发布制品
            </button>
            {catalogue ? (
              <button
                className="secondary-button"
                type="button"
                disabled={busy}
                onClick={() => void submit()}
              >
                刷新制品
              </button>
            ) : null}
          </footer>
        </div>
      </div>
      {publishing ? (
        <ResourceInspector
          title="发布制品"
          onClose={() => {
            setPublishing(undefined);
            publishButton.current?.focus();
          }}
        >
          {errorBanner}
          <p className="muted">{publishing.origin}</p>
          <PublishForm
            busy={busy}
            onSubmit={(input, file) =>
              void submit(
                () =>
                  client.publish(
                    publishing.id,
                    input,
                    file,
                    publishing.version,
                  ),
                "已发布制品。",
              )
            }
          />
        </ResourceInspector>
      ) : null}
    </section>
  );
}

function ArtifactTable({
  items,
  empty,
  origin,
}: {
  readonly origin: string | undefined;
  readonly items: readonly ArtifactRow[];
  readonly empty: string;
}) {
  return (
    <div className="artifact-table-scroll">
      <table className="artifact-table" aria-label="已发布制品">
        <thead>
          <tr>
            <th scope="col">名称</th>
            <th scope="col">制品类型</th>
            <th scope="col">版本</th>
            <th scope="col">系统 / 架构</th>
            <th scope="col">说明</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.key}>
              <th scope="row">
                {item.name}
                {item.toolDisk && origin ? (
                  <details className="workbench-inline-detail">
                    <summary>宿主预热</summary>
                    <p>
                      <code>{`hitchlet tool prewarm ${origin} ${item.toolDisk.repository} ${item.toolDisk.manifestDigest}`}</code>
                    </p>
                    <p>
                      租约工具盘摘要 <code>{item.toolDisk.diskDigest}</code>
                    </p>
                  </details>
                ) : null}
                {item.download ? (
                  <a href={item.download} download className="workbench-link">
                    下载模板
                  </a>
                ) : null}
              </th>
              <td>{artifactKinds[item.kind]}</td>
              <td>{item.version || "—"}</td>
              <td>
                {item.platforms.size ? (
                  <div className="artifact-architectures">
                    {Array.from(item.platforms, ([key, platform]) => {
                      const family =
                        platform.os === "darwin" ? "macos" : platform.os;
                      return (
                        <ArchitectureBadge
                          key={key}
                          architecture={platform.architecture}
                          {...(platform.os
                            ? { platformLabel: platformLabel(platform.os) }
                            : {})}
                          icon={
                            family === "linux" ||
                            family === "macos" ||
                            family === "windows" ? (
                              <ResourcePlatformIcon platform={family} />
                            ) : undefined
                          }
                        />
                      );
                    })}
                  </div>
                ) : (
                  "—"
                )}
              </td>
              <td>{item.descriptions.values().next().value ?? "—"}</td>
            </tr>
          ))}
          {items.length === 0 ? (
            <tr>
              <td colSpan={5} className="artifact-empty">
                {empty}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

function PublishForm({
  busy,
  onSubmit,
}: {
  readonly busy: boolean;
  readonly onSubmit: (input: PublishArtifact, file: File) => void;
}) {
  const [fileName, setFileName] = React.useState("");
  const explicitOs = fileName.length > 0 && !/\.ext4$/iu.test(fileName);
  return (
    <form
      className="source-form"
      aria-label="上传发布制品"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const file = form.get("file");
        if (!(file instanceof File) || file.size === 0) return;
        const tag = String(form.get("tag")).trim();
        const description = String(form.get("description") ?? "").trim();
        const os = form.get("os");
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
              ...(os === "linux" || os === "darwin" || os === "windows"
                ? { os }
                : {}),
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
          <input name="repository" required placeholder="hitchlet/tool-pack" />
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
          操作系统
          <select name="os" required={explicitOs}>
            <option value="">
              {explicitOs ? "请选择目标操作系统" : "按制品格式识别"}
            </option>
            <option value="linux">Linux</option>
            <option value="darwin">macOS</option>
            <option value="windows">Windows</option>
          </select>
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
            accept=".ext4,.vhdx,.vhd,.qcow2,.raw,.img,.dmg,.tar,.tar.gz"
            onChange={(event) =>
              setFileName(event.currentTarget.files?.[0]?.name ?? "")
            }
            required
          />
        </label>
        <button type="submit" className="primary-button">
          {busy ? "正在发布…" : "发布到 Registry"}
        </button>
      </fieldset>
    </form>
  );
}
