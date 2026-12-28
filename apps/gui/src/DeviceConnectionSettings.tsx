import React from "react";
import {
  parseDeviceConnectionDeclaration,
  parseHostEnrollmentOrigin,
  type DeviceConnectionDeclaration,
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
  const input = React.useRef<HTMLInputElement>(null);
  const [file, setFile] = React.useState<File>();
  const locked = disabled || busy;
  async function save(read: () => Promise<DeviceConnectionDeclaration>) {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      let declaration: DeviceConnectionDeclaration;
      try {
        declaration = await read();
      } catch {
        setFailure(
          "无法读取连接声明。请重新用 hitchlet connection 导出 JSON 文件。",
        );
        return;
      }
      const saved = await inventory.saveDeviceConnection(declaration);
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
      if (input.current) input.current.value = "";
      setFile(undefined);
    } catch (cause) {
      setFailure(managementError(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <p>
        在监听节点的私有目录中导出连接声明，将示例地址替换为 Controller
        实际可达的地址。
      </p>
      <p>
        Linux 或 macOS{" "}
        <code>
          umask 077 &amp;&amp; sudo /usr/local/lib/hitchlet/hitchlet connection
          --origin https://device.example:9443 &gt; device-connection.json
        </code>
      </p>
      <p>
        Windows 管理员 PowerShell{" "}
        <code>
          {
            '& "$env:ProgramFiles\\Hitchlet\\hitchlet.exe" connection --origin https://device.example:9443 | Set-Content -Encoding UTF8 device-connection.json'
          }
        </code>
      </p>
      <label>
        连接声明文件{" "}
        <input
          type="file"
          accept="application/json,.json"
          ref={input}
          disabled={locked}
          onChange={(event) => setFile(event.currentTarget.files?.[0])}
        />
      </label>
      <button
        type="button"
        disabled={locked || !file}
        onClick={() => {
          if (file)
            void save(async () =>
              parseDeviceConnectionDeclaration(await file.text()),
            );
        }}
      >
        导入声明
      </button>
      {data?.map((entry) => (
        <AddressEditor
          key={entry.identity}
          entry={entry}
          disabled={locked}
          save={(declaration) => void save(async () => declaration)}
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
  save: (declaration: DeviceConnectionDeclaration) => void;
}) {
  const [draft, setDraft] = React.useState<string>();
  React.useEffect(() => setDraft(undefined), [entry.origin]);
  const origin = parseHostEnrollmentOrigin(draft ?? entry.origin);
  return (
    <fieldset disabled={disabled}>
      <legend>{entry.identity}</legend>
      {entry.status && (
        <p>{entry.status === "online" ? "设备在线" : "等待 WSS 连接"}</p>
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
