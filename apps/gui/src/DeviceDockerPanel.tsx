import React from "react";
import type { HitchletClient } from "@hitchlet/sdk";
import { managementError, useManagementRead } from "./ManagementUI.js";

export function DeviceDockerPanel({
  client,
  machineId,
  connected,
  onAttached,
}: {
  readonly client: HitchletClient;
  readonly machineId: string;
  readonly connected: boolean;
  readonly onAttached: (nodeId: string) => void | Promise<void>;
}) {
  const read = React.useCallback(
    () => client.admin.inventory.deviceInventory(machineId),
    [client, machineId],
  );
  const { data } = useManagementRead(read);
  const engines = data?.snapshot.dockerEngines ?? [];
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  async function attach(engineId: string) {
    setBusy(true);
    setError("");
    try {
      const { nodeId } = await client.admin.inventory.attachDeviceDocker(
        machineId,
        engineId,
      );
      await onAttached(nodeId);
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!engines.length) return null;
  return (
    <section className="admin-card">
      <h3>发现的 Docker Engine</h3>
      <ul>
        {engines.map(({ nativeId, source, version }) => (
          <li key={nativeId}>
            <span>
              {source} · {version} · {nativeId}
            </span>{" "}
            <button
              type="button"
              disabled={!connected || busy}
              onClick={() => void attach(nativeId)}
            >
              接入
            </button>
          </li>
        ))}
      </ul>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
