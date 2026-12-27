import { useCallback, useState } from "react";
import { ComputeClientError, type HitchletClient } from "@hitchlet/sdk";
import { EngineStorageSettings } from "./EngineStorageSettings.js";
import {
  managementError,
  Observation,
  rethrowUnauthorized,
  useManagementRead,
} from "./ManagementUI.js";

export function EngineStoragePanel({
  client,
  machineId,
  nodeId,
  canWrite,
  connected,
  onChange,
  onUnauthorized,
}: {
  readonly client: HitchletClient;
  readonly machineId: string;
  readonly nodeId: string;
  readonly canWrite: boolean;
  readonly connected: boolean;
  readonly onChange: () => Promise<void>;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}) {
  const inventory = client.admin.inventory;
  const load = useCallback(async () => {
    const view = await inventory
      .machineEngines(machineId)
      .catch((error) => rethrowUnauthorized(error, onUnauthorized));
    for (const engine of view.instances) {
      const node = engine.nodes.find((entry) => entry.id === nodeId);
      if (!node) continue;
      return {
        provider: engine.provider,
        storage: node.storage,
        editable:
          node.active &&
          (!engine.retirement || engine.retirement.phase === "retired"),
      };
    }
    return null;
  }, [inventory, machineId, nodeId, onUnauthorized]);
  const state = useManagementRead(load);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const current = state.data;

  return (
    <section className="workbench-section" aria-label="引擎存储">
      <h3>存储</h3>
      {state.error ? <Observation at={state.at} error={state.error} /> : null}
      {current && current.storage !== undefined ? (
        <EngineStorageSettings
          storage={current.storage}
          provider={current.provider}
          readOnly={!canWrite || !current.editable}
          disabled={!connected || saving || !!state.error}
          onSave={async (change) => {
            setSaving(true);
            setError("");
            try {
              const storage = await inventory.configureEngineStorage(
                nodeId,
                change,
                crypto.randomUUID(),
              );
              state.acceptSnapshot({ ...current, storage });
              void onChange();
              return true;
            } catch (failure) {
              if (
                failure instanceof ComputeClientError &&
                failure.statusCode === 401
              )
                onUnauthorized(failure);
              setError(managementError(failure));
              void state.refresh();
              return false;
            } finally {
              setSaving(false);
            }
          }}
        />
      ) : !state.error ? (
        <p className="muted" role="status">
          {state.at === null
            ? "正在读取引擎存储…"
            : "未读取到该节点的存储状态。"}
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
