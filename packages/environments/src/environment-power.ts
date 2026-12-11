import type {
  DevicePowerAction,
  DevicePowerReceipt,
  DevicePowerView,
  InstancePowerAction,
} from "@hitchlet/contracts/admin";

/** Power operations on an identified OS environment, with capability scoped to the current target. */
export interface EnvironmentPower {
  view(environmentId: string): Promise<DevicePowerView>;
  request(
    environmentId: string,
    action: DevicePowerAction,
  ): Promise<DevicePowerReceipt>;
}

/** Native observations for one owned instance or an ordered container group. */
export type InstancePowerState = "running" | "stopped" | "partial";

/** Preview and execution share the same decisions. A mixed group can converge
 * in either direction without restarting members already in the desired state. */
export function instancePowerActions(
  state: InstancePowerState | undefined,
  protection: DevicePowerView["protection"],
  graceful: boolean,
): Record<InstancePowerAction, boolean> {
  const stop = !protection && (state === "running" || state === "partial");
  const restart = !protection && state === "running";
  return {
    shutdown: graceful && stop,
    restart: graceful && restart,
    wake: state === "stopped" || state === "partial",
    forceShutdown: stop,
    forceRestart: restart,
  };
}
