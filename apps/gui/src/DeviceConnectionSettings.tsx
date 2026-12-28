import React from "react";
import {
  parseHostEnrollmentOrigin,
  type DeviceConnectionView,
  type DeviceDialAddress,
} from "@hitchlet/sdk";
import {
  managementError,
  useManagementRead,
  type ManagementUI,
} from "./ManagementUI.js";

type Props = { client: ManagementUI["client"]; disabled: boolean };

export function DeviceConnectionSettings(props: Props) {
  const [opened, setOpened] = React.useState(false);
  return (
    <details onToggle={(event) => setOpened(event.currentTarget.open)}>
      <summary>节点管理连接</summary>
      {opened && <ConnectionForm {...props} />}
    </details>
  );
}

function ConnectionForm({ client, disabled }: Props) {
  const inventory = client.admin.inventory;
  const load = React.useCallback(
    () => inventory.deviceConnections(),
    [inventory],
  );
  const { data, error, refresh, acceptSnapshot } = useManagementRead(load);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [failure, setFailure] = React.useState("");
  const locked = disabled || busy;
  async function save(address: DeviceConnectionView) {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      const saved = await inventory.saveDeviceConnection(address);
      const entries = (data ?? []).filter(
        (item) => item.identity !== saved.identity,
      );
      if (saved.direction === "controller") entries.push(saved);
      acceptSnapshot(entries);
      void refresh();
      setNotice(
        saved.direction === "controller"
          ? "已保存连接地址，握手成功后可在设备清单中查看。"
          : "已停止向该设备拨号。",
      );
    } catch (cause) {
      setFailure(managementError(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      {data?.length === 0 && <p>暂无主动连接的节点。</p>}
      {data?.map((entry) => (
        <AddressEditor
          key={entry.identity}
          entry={entry}
          disabled={locked}
          save={(address) => void save(address)}
        />
      ))}
      {failure || error ? <p role="alert">{failure || error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
    </div>
  );
}

function AddressEditor({
  entry,
  disabled,
  save,
}: {
  entry: DeviceDialAddress;
  disabled: boolean;
  save: (address: DeviceConnectionView) => void;
}) {
  const [draft, setDraft] = React.useState<string>();
  React.useEffect(() => setDraft(undefined), [entry.origin]);
  const origin = parseHostEnrollmentOrigin(draft ?? entry.origin);
  return (
    <fieldset disabled={disabled}>
      <legend>{entry.identity}</legend>
      {entry.status && (
        <p>{entry.status === "online" ? "设备在线" : "正在连接设备"}</p>
      )}
      <label>
        可达地址{" "}
        <input
          type="url"
          value={draft ?? entry.origin}
          onChange={(e) => setDraft(e.currentTarget.value)}
        />
      </label>
      <button
        type="button"
        disabled={
          !origin ||
          entry.origin === origin ||
          (entry.status !== undefined && !origin.startsWith("https:"))
        }
        onClick={() => {
          if (origin)
            save({
              direction: entry.direction,
              identity: entry.identity,
              origin,
            });
        }}
      >
        保存地址
      </button>
      <button
        type="button"
        onClick={() => save({ direction: "device", identity: entry.identity })}
      >
        停止拨号
      </button>
    </fieldset>
  );
}
