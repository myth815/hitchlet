import type {
  DevicePowerAction,
  DevicePowerReceipt,
  DevicePowerView,
  PowerSettingsUpdate,
  WolRoute,
} from "@hitchlet/contracts/admin";
import type { EnvironmentPower } from "@hitchlet/environments";
import {
  HostPower,
  type DevicePowerChannel,
  type HostPowerStore,
  type PlugList,
  type PowerSettingsView,
} from "@hitchlet/power-control";
import type { SmartPlugs } from "./smart-plugs.js";
import { sendLocalWol } from "./power-accessories.js";

/** Wires host power coordination to the device channel, outlets and local WOL. */
export class DevicePower implements EnvironmentPower {
  private readonly host: HostPower;
  constructor(
    store: HostPowerStore,
    channels: DevicePowerChannel,
    readonly plugs: SmartPlugs,
    now: () => number = Date.now,
    wol: (route: WolRoute) => Promise<void> = sendLocalWol,
  ) {
    this.host = new HostPower(store, channels, plugs, wol, now);
  }
  async canRestoreParent(id: string): Promise<boolean> {
    return this.host.canRestoreParent(id);
  }
  async settings(id: string): Promise<PowerSettingsView> {
    return this.host.settings(id);
  }
  async configure(
    id: string,
    input: PowerSettingsUpdate,
  ): Promise<PowerSettingsView> {
    return this.host.configure(id, input);
  }
  async abandon(
    peripheralId: string,
    bindingId: string,
    operationId: string,
    actor: string,
  ): Promise<PlugList> {
    return this.host.abandon(peripheralId, bindingId, operationId, actor);
  }
  async samples(id: string, since: number): ReturnType<HostPower["samples"]> {
    return this.host.samples(id, since);
  }
  async view(id: string): Promise<DevicePowerView> {
    return this.host.view(id);
  }
  async request(
    machineId: string,
    action: DevicePowerAction,
    expectedBindingId?: string | null,
    vmEngineOperationId?: string,
  ): Promise<DevicePowerReceipt> {
    return this.host.request(
      machineId,
      action,
      expectedBindingId,
      vmEngineOperationId,
    );
  }
  async tick(): Promise<void> {
    return this.host.tick();
  }
}
