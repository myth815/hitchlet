import React from "react";
import {
  ComputeClientError,
  SavePublicCloudAccountSchema,
  type PublicCloudCredentialKind,
  type PublicCloudAccount,
  type PublicCloudProviderId,
} from "@hitchlet/sdk";
import {
  managementError,
  useManagementRead,
  type ManagementUI,
} from "./ManagementUI.js";

const platformNames: Readonly<Record<PublicCloudProviderId, string>> = {
  aws: "AWS",
  alibaba: "阿里云",
  tencent: "腾讯云",
  huawei: "华为云",
  azure: "Azure",
  google: "Google Cloud",
  cloudflare: "Cloudflare",
};

interface CredentialField {
  readonly name: string;
  readonly label: string;
  readonly type: "text" | "password" | "file";
}

const fieldsByKind: Readonly<
  Record<PublicCloudCredentialKind, readonly CredentialField[]>
> = {
  "access-key": [
    { name: "accessKeyId", label: "Access Key ID", type: "password" },
    { name: "secretAccessKey", label: "Secret Access Key", type: "password" },
  ],
  "azure-service-principal": [
    { name: "subscriptionId", label: "Subscription ID", type: "text" },
    { name: "tenantId", label: "Tenant ID", type: "text" },
    { name: "clientId", label: "Client ID", type: "text" },
    { name: "clientSecret", label: "Client Secret", type: "password" },
  ],
  "google-service-account": [
    { name: "projectId", label: "目标 Project ID", type: "text" },
    { name: "serviceAccountKey", label: "服务账号 JSON 密钥", type: "file" },
  ],
  "cloudflare-api-token": [
    { name: "accountId", label: "Account ID", type: "text" },
    { name: "apiToken", label: "API Token", type: "password" },
  ],
};

/**
 * Edits a cloud account inline within the Hitchlet administration panel.
 * @param props - Current administrator client, connection state and authorization callback.
 * @returns The account list and one inline editor.
 */
export function PublicCloudPanel({
  client,
  disabled,
  onUnauthorized,
  initialAccount,
  onAccountsChanged,
}: Pick<ManagementUI, "client" | "disabled"> & {
  onUnauthorized: ((error: ComputeClientError) => void) | undefined;
  initialAccount?: PublicCloudAccount;
  onAccountsChanged?: () => void;
}): React.JSX.Element {
  const load = React.useCallback(
    () => client.admin.inventory.cloudAccounts(),
    [client],
  );
  const snapshot = useManagementRead(load);
  const snapshotRef = React.useRef(snapshot);
  snapshotRef.current = snapshot;
  const [draft, setDraft] = React.useState<PublicCloudAccount | null>(
    initialAccount ?? null,
  );
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [error, setError] = React.useState("");
  const canSave = !disabled && !!snapshot.data?.credentialsAvailable && !busy;
  const providers = snapshot.data?.providers ?? [];
  const accounts = snapshot.data?.accounts ?? [];
  const selectedPlatform = providers.find(
    (entry) => entry.id === draft?.provider,
  );
  const fields = selectedPlatform
    ? fieldsByKind[selectedPlatform.credentialKind]
    : [];

  React.useEffect(() => {
    const failure = snapshot.failure;
    if (failure instanceof ComputeClientError && failure.statusCode === 401)
      onUnauthorized?.(failure);
  }, [snapshot.failure, onUnauthorized]);

  /**
   * Loads only public metadata into the editor.
   * @param account - Selected account, or the new account draft identity.
   */
  function select(account: PublicCloudAccount): void {
    setDraft(account);
    setMessage("");
    setError("");
  }

  /**
   * Saves the open account, then refreshes the same list in place.
   * @param event - Submission from this account's editor.
   * @returns A promise resolved when saving and refreshing have finished.
   */
  async function save(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!draft || !canSave) return;
    const { id, name, provider, version } = draft;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const credentials: Record<string, unknown> = {};
      let hasCredentials = false;
      for (const field of fields) {
        const value = data.get(field.name);
        if (typeof value === "string" && value.trim()) {
          credentials[field.name] = value.trim();
          hasCredentials = true;
        } else if (value instanceof File && value.size > 0) {
          if (value.size > 16_384) {
            setError("服务账号 JSON 密钥文件超过 16 KiB。");
            return;
          }
          try {
            credentials[field.name] = JSON.parse(await value.text()) as unknown;
            hasCredentials = true;
          } catch {
            setError("无法读取服务账号 JSON 密钥文件。");
            return;
          }
        }
      }
      const input = SavePublicCloudAccountSchema.safeParse({
        name,
        provider,
        version,
        ...(hasCredentials ? { credentials } : {}),
      });
      if (!input.success) {
        setError("请检查配置名称，以及该平台的标识和凭据是否填写完整。");
        return;
      }
      const account = await client.admin.inventory.saveCloudAccount(
        id,
        input.data,
      );
      select(account);
      const latest = snapshotRef.current.data;
      if (latest) {
        snapshot.acceptSnapshot({
          ...latest,
          accounts: latest.accounts.some((item) => item.id === account.id)
            ? latest.accounts.map((item) =>
                item.id === account.id ? account : item,
              )
            : [...latest.accounts, account],
        });
      }
      setMessage("公有云配置已保存");
      onAccountsChanged?.();
      await snapshot.refresh();
    } catch (failure) {
      if (failure instanceof ComputeClientError && failure.statusCode === 401)
        onUnauthorized?.(failure);
      setError(
        failure instanceof ComputeClientError && failure.statusCode === 409
          ? "配置版本已变化。刷新列表后重新打开该账号。"
          : managementError(failure),
      );
    } finally {
      setBusy(false);
    }
  }

  const editor = draft ? (
    <form
      key={draft.id + ":" + draft.version + ":" + draft.provider}
      className="cloud-account-editor"
      onSubmit={(event) => void save(event)}
      aria-label={draft.version === 0 ? "新增公有云配置" : "编辑公有云配置"}
    >
      <fieldset disabled={!canSave}>
        <label>
          配置名称
          <input
            value={draft.name}
            maxLength={120}
            required
            onChange={(event) =>
              setDraft({ ...draft, name: event.currentTarget.value })
            }
          />
        </label>
        <label>
          云平台
          <select
            disabled={draft.version > 0}
            value={draft.provider}
            onChange={(event) => {
              const platform = providers.find(
                (entry) => entry.id === event.currentTarget.value,
              );
              if (platform) setDraft({ ...draft, provider: platform.id });
            }}
          >
            {providers.map(({ id }) => (
              <option key={id} value={id}>
                {platformNames[id]}
              </option>
            ))}
          </select>
        </label>
        {fields.map((field) => (
          <label key={field.name}>
            {field.label}
            <input
              name={field.name}
              type={field.type}
              accept={
                field.type === "file" ? ".json,application/json" : undefined
              }
              autoComplete="off"
              required={draft.version === 0}
            />
          </label>
        ))}
        {draft.version > 0 ? (
          <p className="muted">
            凭据字段全部留空时沿用原配置。替换时请填写完整。
          </p>
        ) : null}
        <button type="submit">{busy ? "保存中…" : "保存配置"}</button>
      </fieldset>
    </form>
  ) : null;

  return (
    <article className="admin-card" aria-label="公有云管理">
      <div className="section-title-row">
        <h3>公有云</h3>
        <div className="cloud-account-actions">
          <button
            type="button"
            disabled={busy}
            onClick={() => void snapshot.refresh()}
          >
            刷新
          </button>
          <button
            type="button"
            disabled={!canSave || providers.length === 0}
            onClick={() => {
              const first = providers[0];
              if (first)
                select({
                  id: crypto.randomUUID(),
                  name: "",
                  provider: first.id,
                  version: 0,
                });
            }}
          >
            添加公有云
          </button>
        </div>
      </div>
      {snapshot.error ? <p role="alert">{snapshot.error}</p> : null}
      {!snapshot.data && !snapshot.error ? (
        <p role="status">正在读取公有云配置…</p>
      ) : null}
      {snapshot.data && !snapshot.data.credentialsAvailable ? (
        <p>控制器尚未配置凭据存储。</p>
      ) : null}
      {snapshot.data && accounts.length === 0 && !draft ? (
        <p className="muted">还没有公有云配置。</p>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      <ul className="cloud-account-list">
        {accounts.map((account) => {
          const selected = draft?.id === account.id;
          const platform = providers.find(
            (entry) => entry.id === account.provider,
          );
          return (
            <li key={account.id}>
              <button
                className="cloud-account-row"
                type="button"
                aria-expanded={selected}
                disabled={busy}
                onClick={() => (selected ? setDraft(null) : select(account))}
              >
                <strong>{account.name}</strong>
                <span>
                  {platformNames[account.provider]} ·{" "}
                  {platform?.resourceKind === "edge" ? "边缘服务 · " : ""}
                  {platform?.available ? "适配器可用" : "待接入"}
                </span>
              </button>
              {selected ? editor : null}
            </li>
          );
        })}
      </ul>
      {draft?.version === 0 ? editor : null}
    </article>
  );
}
