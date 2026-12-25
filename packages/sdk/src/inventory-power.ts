import {
  DevicePowerRequestSchema,
  InstancePowerRequestSchema,
  DevicePowerReceiptSchema,
  DevicePowerViewSchema,
  type DevicePowerAction,
  type PowerSettingsUpdate,
  PowerSettingsUpdateSchema,
  PowerSettingsViewSchema,
  PowerSamplesSchema,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { randomKey } from "./request.js";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Machine power policy, samples and explicit device/instance power actions. */
export class InventoryPowerCommands {
  constructor(private readonly http: HttpTransport) {}
  powerSettings(machineId: string) {
    return this.http.request(
      `/v1/machines/${path(machineId)}/power-settings`,
      "GET",
      undefined,
      (value) => parseResponse(PowerSettingsViewSchema, value),
    );
  }
  updatePowerSettings(machineId: string, settings: PowerSettingsUpdate) {
    // A caller can edit a read view. Neither observation is user configuration.
    const {
      wolOptions: _routes,
      reportedAcRecovery: _ac,
      ...update
    }: PowerSettingsUpdate & {
      wolOptions?: unknown;
      reportedAcRecovery?: unknown;
    } = settings;
    return this.http.request(
      `/v1/machines/${path(machineId)}/power-settings`,
      "PUT",
      PowerSettingsUpdateSchema.parse(update),
      (value) => parseResponse(PowerSettingsViewSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  powerSamples(machineId: string, minutes: number) {
    return this.http.request(
      `/v1/machines/${path(machineId)}/power-samples?minutes=${minutes}`,
      "GET",
      undefined,
      (value) => parseResponse(PowerSamplesSchema, value),
    );
  }
  devicePower(
    machineId: string,
    scope: "machines" | "environments" = "machines",
  ) {
    return this.http.request(
      `/v1/${scope}/${path(machineId)}/device-power`,
      "GET",
      undefined,
      (value) => parseResponse(DevicePowerViewSchema, value),
    );
  }

  requestDevicePower(
    machineId: string,
    action: DevicePowerAction,
    scope: "machines" | "environments" = "machines",
    expectedBindingId?: string | null,
    vmEngineOperationId?: string,
  ) {
    return this.http.request(
      `/v1/${scope}/${path(machineId)}/device-power`,
      "POST",
      (scope === "machines"
        ? DevicePowerRequestSchema
        : InstancePowerRequestSchema
      ).parse({
        action,
        ...(vmEngineOperationId ? { vmEngineOperationId } : {}),
        ...(scope === "machines" && expectedBindingId !== undefined
          ? { expectedBindingId }
          : {}),
      }),
      (value) => parseResponse(DevicePowerReceiptSchema, value),
      { key: randomKey(), retry: false },
    );
  }
}
