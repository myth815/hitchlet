import React from "react";
import {
    ComputeClientError,
    type ArtifactSource,
    type ArtifactSourceCatalogue,
    type HitchletClient,
    type PublishArtifact,
    type RegisterArtifact,
    type SaveArtifactSource,
    type SourceArtifact,
} from "@hitchlet/sdk";

type SourceClient = HitchletClient["artifactSources"];
type SourceAction = "settings" | "register" | "publish";
type SubmitAction = () => Promise<string>;
const artifactKinds: Readonly<Record<SourceArtifact["kind"], string>> = {
    "docker-image": "Docker 镜像",
    "tool-pack": "工具包",
    "vm-template": "VM 模板",
};
const errors: Readonly<Record<string, string>> = {
    registry_auth_required: "仓库要求认证。检查访问凭据及仓库写入权限。",
    registry_unavailable: "仓库请求失败，请检查连接及源地址。",
    artifact_missing: "仓库没有找到这个引用，或当前凭据无权读取。",
    artifact_invalid: "远端清单与制品格式或摘要不一致。",
    artifact_tag_conflict: "这个标签已指向另一个制品，请选新标签。",
    artifact_layer_too_large: "GHCR 单层上限为 10 GB。请选择更小的文件或其他源。",
    access_material_unavailable: "控制器的加密凭据存储不可用。",
    conflict: "源配置刚刚被修改，请刷新后重试。",
};
const newSource: ArtifactSource = {
    id: "", name: "", origin: "https://", cacheOrigin: null, version: 0, hasCredential: false,
};

/**
 * Renders the administrator source list with the selected source expanded in place.
 * @param props - Authenticated catalogue client and session failure callback.
 * @returns Source catalogue workspace.
 */
export function ArtifactSourcesWorkspace(props: {
    readonly client: SourceClient;
    readonly onUnauthorized: (error: unknown) => void;
}): React.ReactElement
{
    const [catalogue, setCatalogue] = React.useState<ArtifactSourceCatalogue | null>(null);
    const [selected, setSelected] = React.useState<string | null>(null);
    const [action, setAction] = React.useState<SourceAction | null>(null);
    const [busy, setBusy] = React.useState<boolean>(false);
    const [status, setStatus] = React.useState<string>("");
    const [error, setError] = React.useState<string>("");
    const [probe, setProbe] = React.useState<{ sourceId: string; origin: boolean; cache: boolean | null } | null>(null);

    /** @param failure - Error to report using the current authenticated workspace. */
    const failed = React.useCallback((failure: unknown): void => {
        if (failure instanceof ComputeClientError && failure.statusCode === 401)
            props.onUnauthorized(failure);
        setError(failure instanceof ComputeClientError
            ? errors[failure.code] ?? failure.message
            : failure instanceof Error ? failure.message : "操作失败");
    }, [props.onUnauthorized]);

    React.useEffect((): (() => void) => {
        let active: boolean = true;
        void props.client.list().then((result: ArtifactSourceCatalogue): void => {
            if (active) setCatalogue(result);
        }).catch((failure: unknown): void => {
            if (active) failed(failure);
        });
        return (): void => { active = false; };
    }, [props.client, failed]);

    /**
     * Runs one administrative action and refreshes authoritative state.
     * @param operation - Action to execute.
     * @param reload - Whether it updates the source catalogue.
     */
    async function run(operation: SubmitAction, reload: boolean = true): Promise<void>
    {
        setBusy(true);
        setError("");
        setStatus("");
        try
        {
            const outcome: string = await operation();
            if (reload)
                setCatalogue(await props.client.list());
            setStatus(outcome);
        }
        catch (failure)
        {
            failed(failure);
        }
        finally
        {
            setBusy(false);
        }
    }

    /** @param id - Source to expand, or an empty identifier for a new source. */
    function select(id: string): void
    {
        setSelected(selected === id ? null : id);
        setAction(id ? null : "settings");
        setError("");
        setStatus("");
    }

    /**
     * Saves source settings and opens the authoritative record.
     * @param id - Chosen source identifier.
     * @param settings - Editable configuration.
     */
    function save(id: string, settings: SaveArtifactSource): void
    {
        void run(async (): Promise<string> => {
            await props.client.save(id, settings);
            setSelected(id);
            setAction(null);
            return "已保存";
        });
    }

    return (
        <section className="panel sources-workspace" aria-label="源目录">
            <header className="sources-heading">
                <h2>制品源</h2>
                <button type="button" onClick={(): void => select("")} disabled={busy}>添加源</button>
            </header>
            {error ? <p role="alert" className="error-banner">{error}</p> : null}
            {status ? <p role="status" className="notice">{status}</p> : null}
            {!catalogue && !error ? <p role="status">正在读取制品源…</p> : null}
            {selected === "" ? <SourceSettings key="new" source={newSource} busy={busy} onSave={save} /> : null}
            {catalogue?.sources.map((source: ArtifactSource): React.ReactElement => (
                <article key={source.id} className="source-entry">
                    <button className="source-entry-button" type="button" aria-expanded={selected === source.id}
                        onClick={(): void => select(source.id)} disabled={busy}>
                        <span><strong>{source.name}</strong><small>{source.origin}</small></span>
                        <span>{source.id === "ghcr" ? "默认源" : "OCI"} {selected === source.id ? "▴" : "▾"}</span>
                    </button>
                    {selected === source.id ? (
                        <div className="source-details">
                            <dl className="source-facts">
                                <div><dt>公有云来源</dt><dd>{source.origin}</dd></div>
                                <div><dt>私有云缓存</dt><dd>{source.cacheOrigin ?? "未配置，使用源站"}</dd></div>
                                <div><dt>访问凭据</dt><dd>{source.hasCredential ? "已配置" : "未配置"}</dd></div>
                            </dl>
                            {probe?.sourceId === source.id ? (
                                <p role="status">源站{probe.origin ? "可达" : "不可达"}{probe.cache === null ? "" : ` · 缓存${probe.cache ? "可达" : "不可达"}`}</p>
                            ) : null}
                            <div className="source-actions">
                                <button type="button" disabled={busy} onClick={(): void => setAction("settings")}>编辑源</button>
                                <button type="button" disabled={busy} onClick={(): void => {
                                    void run(async (): Promise<string> => {
                                        setProbe({ sourceId: source.id, ...await props.client.check(source.id) });
                                        return "";
                                    }, false);
                                }}>验证连接</button>
                                <button type="button" disabled={busy} onClick={(): void => setAction("register")}>登记已有制品</button>
                                <button type="button" disabled={busy} onClick={(): void => setAction("publish")}>上传发布</button>
                            </div>
                            {action === "settings" ? <SourceSettings key={source.id} source={source} busy={busy} onSave={save} /> : null}
                            {action === "register" ? <RegisterForm busy={busy} onSubmit={(input: RegisterArtifact): void => {
                                void run(async (): Promise<string> => {
                                    const artifact: SourceArtifact = await props.client.register(source.id, input);
                                    setAction(null);
                                    return "登记成功 · " + artifact.digest;
                                });
                            }} /> : null}
                            {action === "publish" ? <PublishForm busy={busy} onSubmit={(input: PublishArtifact, file: File): void => {
                                void run(async (): Promise<string> => {
                                    const artifact: SourceArtifact = await props.client.publish(source.id, input, file);
                                    setAction(null);
                                    return "发布并回读成功 · " + artifact.digest;
                                });
                            }} /> : null}
                            <ArtifactList items={catalogue.artifacts.filter((item: SourceArtifact): boolean => item.sourceId === source.id)} />
                        </div>
                    ) : null}
                </article>
            ))}
        </section>
    );
}

/**
 * Edits a source and accepts write-only credentials.
 * @param props - Selected source, action state and save callback.
 * @returns Source configuration form.
 */
function SourceSettings(props: {
    readonly source: ArtifactSource;
    readonly busy: boolean;
    readonly onSave: (id: string, input: SaveArtifactSource) => void;
}): React.ReactElement
{
    return (
        <form className="source-form" aria-label="源设置" onSubmit={(event: React.FormEvent<HTMLFormElement>): void => {
            event.preventDefault();
            const form: FormData = new FormData(event.currentTarget);
            const password: string = String(form.get("password") ?? "");
            const clearCredential: boolean = form.get("clearCredential") !== null;
            props.onSave(props.source.id || String(form.get("id")), {
                version: props.source.version,
                name: String(form.get("name")),
                origin: props.source.id ? props.source.origin : String(form.get("origin")),
                cacheOrigin: String(form.get("cacheOrigin") ?? "").trim() || null,
                ...(clearCredential ? { credential: null } : password ? {
                    credential: { username: String(form.get("username") ?? ""), password },
                } : {}),
            });
        }}>
            {!props.source.id ? <label>源标识<input name="id" required pattern="[a-z][a-z0-9\\-]{0,47}" placeholder="team-registry" /></label> : null}
            <label>名称<input name="name" defaultValue={props.source.name} maxLength={100} required /></label>
            {!props.source.id ? <label>源地址<input name="origin" type="url" required placeholder="https://registry.example.com" /></label> : null}
            <label>NORA 缓存地址<input name="cacheOrigin" type="url" defaultValue={props.source.cacheOrigin ?? ""} placeholder="https://nora.example.com" /></label>
            <label>访问用户名<input name="username" autoComplete="off" /></label>
            <label>访问令牌<input name="password" type="password" autoComplete="new-password" /></label>
            {props.source.hasCredential ? <label><span><input name="clearCredential" type="checkbox" /> 移除已存凭据</span></label> : null}
            <button type="submit" disabled={props.busy}>保存源</button>
        </form>
    );
}

/**
 * Registers a repository and existing tag or digest.
 * @param props - Action state and registration callback.
 * @returns Existing artifact form.
 */
function RegisterForm(props: {
    readonly busy: boolean;
    readonly onSubmit: (input: RegisterArtifact) => void;
}): React.ReactElement
{
    return (
        <form className="source-form" aria-label="登记已有制品" onSubmit={(event: React.FormEvent<HTMLFormElement>): void => {
            event.preventDefault();
            const form: FormData = new FormData(event.currentTarget);
            const kind: RegisterArtifact["kind"] = form.get("kind") === "tool-pack" ? "tool-pack"
                : form.get("kind") === "vm-template" ? "vm-template" : "docker-image";
            props.onSubmit({ kind, repository: String(form.get("repository")), reference: String(form.get("reference")) });
        }}>
            <label>制品类型<select name="kind"><option value="docker-image">Docker 镜像</option><option value="tool-pack">工具包</option><option value="vm-template">VM 模板</option></select></label>
            <label>仓库路径<input name="repository" required placeholder="myth815/example" /></label>
            <label>标签或 digest<input name="reference" required placeholder="1.0.0" /></label>
            <button type="submit" disabled={props.busy}>验证并登记</button>
        </form>
    );
}

/**
 * Publishes a supplied portable disk and its declarative metadata.
 * @param props - Action state and publishing callback.
 * @returns Upload form.
 */
function PublishForm(props: {
    readonly busy: boolean;
    readonly onSubmit: (input: PublishArtifact, file: File) => void;
}): React.ReactElement
{
    return (
        <form className="source-form" aria-label="上传发布" onSubmit={(event: React.FormEvent<HTMLFormElement>): void => {
            event.preventDefault();
            const form: FormData = new FormData(event.currentTarget);
            const file: FormDataEntryValue | null = form.get("file");
            if (!(file instanceof File) || file.size === 0)
                return;
            const description: string = String(form.get("description") ?? "").trim();
            props.onSubmit({
                kind: form.get("kind") === "vm-template" ? "vm-template" : "tool-pack",
                repository: String(form.get("repository")), tag: String(form.get("tag")), fileName: file.name,
                declaration: {
                    name: String(form.get("name")), version: String(form.get("tag")),
                    architecture: form.get("architecture") === "arm64" ? "arm64" : "amd64",
                    ...(description ? { description } : {}),
                },
            }, file);
        }}>
            <label>制品类型<select name="kind"><option value="tool-pack">工具包</option><option value="vm-template">VM 模板</option></select></label>
            <label>仓库路径<input name="repository" required placeholder="myth815/hitchlet-tool-pack" /></label>
            <label>版本标签<input name="tag" required placeholder="1.0.0" /></label>
            <label>制品名称<input name="name" maxLength={100} required /></label>
            <label>架构<select name="architecture"><option value="amd64">x86-64</option><option value="arm64">ARM64</option></select></label>
            <label>说明<input name="description" maxLength={1600} /></label>
            <label>包文件<input name="file" type="file" accept=".ext4,.vhdx,.vhd,.qcow2,.raw,.img" required /></label>
            <button type="submit" disabled={props.busy}>{props.busy ? "正在发布…" : "发布到源站"}</button>
        </form>
    );
}

/**
 * Displays registered immutable references for the expanded source.
 * @param props - Entries for the selected source.
 * @returns Provenance list.
 */
function ArtifactList(props: { readonly items: readonly SourceArtifact[] }): React.ReactElement
{
    return <section className="source-artifacts" aria-label="已登记制品">
        <h3>已登记制品</h3>
        {props.items.length === 0 ? <p>暂无制品。</p> : (
            <ul>{props.items.map((item: SourceArtifact): React.ReactElement => (
                <li key={item.repository + "@" + item.digest}>
                    <strong>{item.repository}</strong> <span>{artifactKinds[item.kind]} · {item.reference}</span>
                    <code>{item.digest}</code>
                </li>
            ))}</ul>
        )}
    </section>;
}
