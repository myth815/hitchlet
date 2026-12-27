import { useId, useState } from "react";
import type { HitchletClient, MachineEngineInstance } from "@hitchlet/sdk";

type Storage = NonNullable<MachineEngineInstance["nodes"][number]["storage"]>;
type Change = Parameters<
  HitchletClient["admin"]["inventory"]["configureEngineStorage"]
>[1];

/** One storage editor shared by installations of all supported engines. */
export function EngineStorageSettings({
  storage,
  provider,
  disabled,
  readOnly = false,
  onSave,
}: {
  storage: Storage | null;
  provider: MachineEngineInstance["provider"];
  disabled: boolean;
  readOnly?: boolean;
  onSave: (change: Change) => Promise<boolean>;
}) {
  const id = useId();
  const localOnly = provider === "tart";
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<Storage["kind"]>("local");
  const [path, setPath] = useState("");
  const [expectedRevisionId, setRevision] = useState<string | null>(null);

  function open() {
    setKind(localOnly ? "local" : (storage?.kind ?? "local"));
    setPath(storage?.path ?? "");
    setRevision(storage?.revisionId ?? null);
    setEditing(true);
  }

  return (
    <div className="workbench-section">
      <div className="workbench-toolbar">
        <span>{storage ? storage.path : "存储未配置"}</span>
        {!readOnly && !editing ? (
          <button
            type="button"
            className="secondary-button"
            disabled={disabled}
            onClick={open}
          >
            配置存储
          </button>
        ) : null}
      </div>
      {!readOnly && editing ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void onSave({ kind, path, expectedRevisionId }).then((saved) => {
              if (saved) setEditing(false);
            });
          }}
        >
          <label htmlFor={id + "-kind"}>存储类型</label>
          <select
            id={id + "-kind"}
            value={kind}
            disabled={disabled}
            onChange={(event) =>
              setKind(event.target.value === "nas" ? "nas" : "local")
            }
          >
            <option value="local">本地</option>
            {!localOnly ? <option value="nas">NAS</option> : null}
          </select>
          <label htmlFor={id + "-path"}>引擎存储路径</label>
          <input
            id={id + "-path"}
            required
            value={path}
            placeholder={
              provider === "hyperv" ? "D:\\Hitchlet" : "/mnt/hitchlet"
            }
            disabled={disabled}
            onChange={(event) => setPath(event.target.value)}
          />
          <small className="muted">
            {localOnly
              ? "填写与模板位于同一 APFS 卷的专用目录。"
              : "填写该引擎正在使用的实际存储目录。"}
          </small>
          <button
            type="submit"
            className="secondary-button"
            disabled={disabled || !path.trim()}
          >
            保存
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={disabled}
            onClick={() => setEditing(false)}
          >
            关闭
          </button>
        </form>
      ) : null}
    </div>
  );
}
