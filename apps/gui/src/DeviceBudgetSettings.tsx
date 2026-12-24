import React from "react";
import type { HitchletClient } from "@hitchlet/sdk";
import { managementError } from "./ManagementUI.js";
import type { TopologyMachine } from "./resource-topology-model.js";

const amounts = [
  ["cpuMillis", "CPU（m）"],
  ["memoryMiB", "内存（MiB）"],
  ["scratchMiB", "临时盘（MiB）"],
] as const;
const names = ["systemReserve", "maximum", "attendedMaximum"] as const;
type Amounts = TopologyMachine["systemReserve"];

function readAmounts(
  data: FormData,
  name: (typeof names)[number],
): Amounts | undefined {
  const values = amounts.map(([key]) =>
    String(data.get(`${name}.${key}`) ?? "").trim(),
  );
  if (name !== "systemReserve" && values.every((value) => value === ""))
    return undefined;
  if (
    values.some(
      (value) => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)),
    )
  )
    throw new Error("请为该组填全三个非负整数，或取消整组上限。");
  return {
    cpuMillis: Number(values[0]),
    memoryMiB: Number(values[1]),
    scratchMiB: Number(values[2]),
  };
}

export function DeviceBudgetSettings({
  client,
  machine,
  connected,
  onRefresh,
}: {
  readonly client: HitchletClient;
  readonly machine: TopologyMachine;
  readonly connected: boolean;
  readonly onRefresh: () => Promise<void>;
}) {
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [devices, setDevices] = React.useState<TopologyMachine[]>([]);
  const [selected, setSelected] = React.useState("");
  const shared = machine.usageMode === "shared";
  const run = async (action: () => Promise<unknown>, refresh = true) => {
    setBusy(true);
    setError("");
    try {
      await action();
      if (refresh) await onRefresh();
    } catch (error) {
      setError(managementError(error));
    } finally {
      setBusy(false);
    }
  };
  const group = (
    name: (typeof names)[number],
    label: string,
    value?: Amounts,
  ) => (
    <fieldset className="workbench-section">
      <legend>{label}</legend>
      {amounts.map(([key, unit]) => (
        <label className="workbench-field-row" key={key}>
          <span>{unit}</span>
          <input
            type="number"
            min="0"
            step="1"
            name={`${name}.${key}`}
            defaultValue={value?.[key] ?? ""}
          />
        </label>
      ))}
    </fieldset>
  );
  return (
    <>
      <details>
        <summary>出租额度</summary>
        <form
          key={machine.version}
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            try {
              const maximum = readAmounts(data, "maximum");
              const attendedMaximum = shared
                ? readAmounts(data, "attendedMaximum")
                : machine.budget.attendedMaximum;
              const systemReserve = readAmounts(data, "systemReserve")!;
              void run(async () => {
                await client.admin.updateMachineBudget(machine.machineId, {
                  expectedVersion: machine.version,
                  budget: {
                    ...(maximum ? { maximum } : {}),
                    ...(attendedMaximum ? { attendedMaximum } : {}),
                    blockWhileInUse: shared
                      ? data.has("blockWhileInUse")
                      : (machine.budget.blockWhileInUse ?? false),
                  },
                  systemReserve,
                });
              });
            } catch (error) {
              setError(
                error instanceof Error ? error.message : managementError(error),
              );
            }
          }}
        >
          {group("systemReserve", "系统保留", machine.systemReserve)}
          {group("maximum", "出租上限（可留空）", machine.budget.maximum)}
          {shared ? (
            <>
              {group(
                "attendedMaximum",
                "使用中上限（可留空）",
                machine.budget.attendedMaximum,
              )}
              <label>
                <input
                  type="checkbox"
                  name="blockWhileInUse"
                  defaultChecked={machine.budget.blockWhileInUse ?? false}
                />{" "}
                有人登录时停止接收新任务
              </label>
            </>
          ) : null}
          <button type="submit" disabled={!connected || busy}>
            保存额度
          </button>
        </form>
      </details>
      {machine.deviceBindingRequired ? (
        <div className="workbench-toolbar">
          <button
            type="button"
            disabled={!connected || busy}
            onClick={() =>
              void run(async () => {
                const machines = await client.admin.machines();
                setDevices(
                  machines.filter(
                    (item) =>
                      item.deviceEnrollmentId &&
                      item.nodes.length === 0 &&
                      item.machineId !== machine.machineId,
                  ),
                );
              }, false)
            }
          >
            选择已登记的 Go 设备
          </button>
          {devices.length > 0 ? (
            <>
              <select
                aria-label="Go 设备"
                value={selected}
                onChange={(event) => setSelected(event.target.value)}
              >
                <option value="">选择同一台设备</option>
                {devices.map((device) => (
                  <option
                    key={device.machineId}
                    value={device.deviceEnrollmentId!}
                  >
                    {device.name} · {device.machineId}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!selected || !connected || busy}
                onClick={() =>
                  void run(() =>
                    client.admin.bindMachineDevice(machine.machineId, selected),
                  )
                }
              >
                接回原账本
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="error-inline">
          {error}
        </p>
      ) : null}
    </>
  );
}
