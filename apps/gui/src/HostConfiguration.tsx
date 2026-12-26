import React from "react";
import {
  parseMachineDisplayName,
  type ComputeClientError,
  type HitchletClient,
} from "@hitchlet/sdk";
import { HostRetirementActions } from "./HostEnrollmentPanel.js";
import { DeviceRemoteDesktop } from "./DeviceRemoteDesktop.js";
import { MachineEnginesPanel } from "./MachineEnginesPanel.js";
import { VmDeviceTransportPanel } from "./VmDeviceTransportPanel.js";
import { DeviceBudgetSettings } from "./DeviceBudgetSettings.js";
import { DevicePowerControls } from "./DevicePowerControls.js";
import { HostSettingTabs } from "./HostSettingTabs.js";
import { PowerSettingsPanel } from "./PowerSettings.js";
import { managementError } from "./ManagementUI.js";
import type {
  HostRetirement,
  TopologyMachine,
  TreeEntry,
} from "./resource-topology-model.js";
import type { Navigate } from "./workspace-route.js";

export function HostConfiguration({
  client,
  machine,
  inventoryMachine,
  status,
  os,
  insideVm,
  retirement,
  canWrite,
  connected,
  navigate,
  onRefresh,
  onRetired,
  onUnauthorized,
  onEngineRegistered,
}: {
  readonly client: HitchletClient;
  readonly machine: TopologyMachine;
  readonly inventoryMachine: boolean;
  readonly status: TreeEntry["status"];
  readonly os: "linux" | "macos" | "windows" | undefined;
  readonly insideVm: boolean;
  readonly retirement: HostRetirement | undefined;
  readonly canWrite: boolean;
  readonly connected: boolean;
  readonly navigate: Navigate;
  readonly onRefresh: () => Promise<void>;
  readonly onRetired: () => Promise<void>;
  readonly onUnauthorized: (error: ComputeClientError) => void;
  readonly onEngineRegistered: () => void;
}) {
  const registered = retirement?.state === "registered";
  const operational = !retirement || registered;
  const writeHost = inventoryMachine && canWrite;
  const configureEngines = writeHost && machine.source === "local";
  return (
    <>
      {writeHost ? (
        <section className="workbench-section" aria-label="设备操作">
          <h3>设备操作</h3>
          <div className="workbench-toolbar">
            <DevicePowerControls
              {...{ client, machine, status, connected, onRefresh }}
            />
            {operational ? (
              <MachineAdmissionToggle
                {...{ client, machine, connected, onRefresh }}
              />
            ) : null}
            {retirement ? (
              <HostRetirementActions
                client={client}
                host={{ ...retirement, name: machine.name }}
                disabled={!connected}
                onRetired={onRetired}
              />
            ) : null}
          </div>
        </section>
      ) : null}
      <section className="workbench-section" aria-label="设备配置">
        <h3>设备配置</h3>
        <MachineDisplayName
          {...{ client, machine, connected, onRefresh }}
          canEdit={writeHost}
        />
        {configureEngines && operational ? (
          <>
            <MachineUsageMode {...{ client, machine, connected, onRefresh }} />
            <DeviceBudgetSettings
              key={machine.machineId}
              {...{ client, machine, connected, onRefresh }}
            />
          </>
        ) : null}
      </section>
      {operational ? (
        <PowerSettingsPanel
          key={machine.machineId}
          client={client}
          machineId={machine.machineId}
          disabled={!canWrite || !connected}
          onRefresh={onRefresh}
        />
      ) : null}
      {writeHost && registered && os ? (
        <DeviceRemoteDesktop
          client={client.remote}
          machineId={machine.machineId}
          os={os}
          navigate={navigate}
          disabled={!connected}
        />
      ) : null}
      {configureEngines ? (
        <MachineEnginesPanel
          key={"engines:" + machine.machineId}
          client={client}
          machineId={machine.machineId}
          usageMode={machine.usageMode}
          connected={connected}
          navigate={navigate}
          onChanged={onEngineRegistered}
          allowVmSetup={!insideVm}
          vmTransport={
            operational && (os === "macos" || os === "windows") ? (
              <VmDeviceTransportPanel
                client={client}
                machineId={machine.machineId}
                connected={connected}
                onChanged={onRefresh}
                onUnauthorized={onUnauthorized}
              />
            ) : null
          }
        />
      ) : null}
    </>
  );
}

type HostFieldProps = Pick<
  React.ComponentProps<typeof HostConfiguration>,
  "client" | "machine" | "connected" | "onRefresh"
>;

function MachineAdmissionToggle({
  client,
  machine,
  connected,
  onRefresh,
}: HostFieldProps) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const active = machine.admission === "enabled";
  const storageBlocked =
    machine.storageAdmissionBlocker === "engine_storage_unconfigured";
  async function change() {
    const action = active ? "关闭接单" : "开启接单";
    if (
      !connected ||
      busy ||
      !window.confirm(action + "（" + machine.name + "）？")
    )
      return;
    setBusy(true);
    setError("");
    try {
      await client.admin.management.admission(
        "machines",
        machine.machineId,
        {
          admission: active ? "disabled" : "enabled",
          expectedVersion: machine.version,
          reason: "Device admission configuration",
        },
        crypto.randomUUID(),
      );
      await onRefresh();
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="secondary-button host-action-switch"
        role="switch"
        aria-label="接单"
        aria-checked={active}
        title={storageBlocked ? "存储未配置" : undefined}
        disabled={!connected || busy || (!active && storageBlocked)}
        onClick={() => void change()}
      >
        接单
        <span className="switch-track" aria-hidden="true" />
      </button>
      {storageBlocked ? <span className="muted">存储未配置</span> : null}
      {error ? (
        <p className="host-action-feedback" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

function MachineUsageMode({
  client,
  machine,
  connected,
  onRefresh,
}: HostFieldProps) {
  const [pending, setPending] = React.useState<TopologyMachine["usageMode"]>();
  const [error, setError] = React.useState("");

  async function change(mode: TopologyMachine["usageMode"]) {
    if (!connected || pending || mode === machine.usageMode) return;
    setPending(mode);
    setError("");
    try {
      await client.admin.inventory.setMachineUsageMode(machine.machineId, mode);
      await onRefresh();
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setPending(undefined);
    }
  }
  return (
    <>
      <HostSettingTabs
        label="使用方式"
        options={[
          ["dedicated", "完全托管"],
          ["shared", "人机共用"],
        ]}
        value={pending ?? machine.usageMode}
        disabled={!connected || !!pending}
        onChange={change}
      />
      {error ? <p role="alert">{error}</p> : null}
    </>
  );
}

function MachineDisplayName({
  client,
  machine,
  canEdit,
  connected,
  onRefresh,
}: HostFieldProps & { readonly canEdit: boolean }) {
  const [draft, setDraft] = React.useState<string>();
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const errorId = React.useId();

  function cancel() {
    setDraft(undefined);
    setError("");
  }

  async function save(value: string) {
    if (!connected || !canEdit || saving) return;
    const name = parseMachineDisplayName(value);
    if (!name) {
      setError("机器名需为 1 至 120 个字符，不能包含控制字符。");
      return;
    }
    if (name === machine.name) return cancel();
    setSaving(true);
    setError("");
    try {
      await client.admin.inventory.renameMachine(machine.machineId, name);
      await onRefresh();
      setDraft(undefined);
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="host-setting-row host-machine-name">
      <span>机器名</span>
      {canEdit && draft !== undefined ? (
        <input
          aria-label="机器名"
          autoFocus
          enterKeyHint="done"
          autoComplete="off"
          readOnly={saving}
          disabled={!connected}
          aria-busy={saving}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
          value={draft}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setError("");
          }}
          onBlur={() => {
            if (!saving) cancel();
          }}
          onKeyDown={(event) => {
            if (
              event.nativeEvent.isComposing ||
              event.keyCode === 229 ||
              saving
            )
              return;
            if (event.key === "Enter") {
              event.preventDefault();
              if (!event.repeat) void save(event.currentTarget.value);
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancel();
            }
          }}
        />
      ) : (
        <div className="host-machine-alias">
          <span>{machine.name}</span>
          {canEdit ? (
            <button
              type="button"
              className="host-name-edit"
              aria-label="编辑机器名"
              title="编辑机器名"
              disabled={!connected}
              onClick={() => setDraft(machine.name)}
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="m15 5 4 4M4 16 16.5 3.5a2.83 2.83 0 0 1 4 4L8 20l-5 1z" />
              </svg>
            </button>
          ) : null}
        </div>
      )}
      {error ? (
        <p role="alert" id={errorId}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
