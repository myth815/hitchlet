import React from "react";
import {
  parseHostEnrollmentOrigin,
  type ComputeClientError,
  type HitchletClient,
} from "@hitchlet/sdk";
import {
  managementError,
  rethrowUnauthorized,
  useManagementRead,
} from "./ManagementUI.js";

export function ControllerAddressSettings({
  client,
  disabled,
  onUnauthorized,
}: {
  readonly client: HitchletClient;
  readonly disabled: boolean;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}) {
  const load = React.useCallback(
    () =>
      client.admin.inventory
        .controllerAddress()
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, onUnauthorized],
  );
  const { data, error, refresh } = useManagementRead(load);
  const [draft, setDraft] = React.useState<string>();
  const [saving, setSaving] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [saveError, setSaveError] = React.useState("");
  const address = draft ?? data?.origin ?? "";
  const value = address.trim();
  const origin = value
    ? parseHostEnrollmentOrigin(
        value.includes("://") ? value : "https://" + value,
      )
    : null;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (
      !data ||
      disabled ||
      saving ||
      origin === undefined ||
      origin === data.origin
    )
      return;
    setSaving(true);
    setSaveError("");
    setNotice("");
    try {
      const saved = await client.admin.inventory
        .saveControllerAddress(origin)
        .catch((failure: unknown) =>
          rethrowUnauthorized(failure, onUnauthorized),
        );
      setDraft(saved.origin ?? "");
      await refresh();
      setDraft(undefined);
      setNotice("已保存");
    } catch (failure) {
      setSaveError(managementError(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="workbench-section admin-card"
      aria-label="Hitchlet 访问域名"
      onSubmit={(event) => void save(event)}
    >
      <h3>Hitchlet 访问域名</h3>
      <label>
        域名
        <input
          name="controller-origin"
          value={address}
          placeholder={data?.deploymentOrigin ?? "hitchlet.example.com"}
          disabled={!data || disabled || saving}
          aria-invalid={origin === undefined}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setNotice("");
            setSaveError("");
          }}
        />
      </label>
      <p className="muted">
        用于新设备的下载和回连。域名默认使用 HTTPS，也可以填写完整的 HTTP 地址。
      </p>
      {origin === undefined ? (
        <p role="alert">请输入域名或完整的 HTTP、HTTPS 地址。</p>
      ) : null}
      {error || saveError ? <p role="alert">{error || saveError}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      <button
        type="submit"
        disabled={
          !data ||
          disabled ||
          saving ||
          origin === undefined ||
          origin === data.origin
        }
      >
        保存域名
      </button>
    </form>
  );
}
