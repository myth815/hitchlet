import {
  DeviceInventorySchema,
  DeviceDockerAttachSchema,
  DeviceDockerBindingSchema,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { randomKey } from "./request.js";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Enrolled device facts and Docker engine attachment. */
export class InventoryDevicesCommands {
  constructor(private readonly http: HttpTransport) {}
  deviceInventory(id: string) {
    return this.http.request(
      "/v1/machines/" + path(id) + "/device-inventory",
      "GET",
      undefined,
      (value) => parseResponse(DeviceInventorySchema, value),
    );
  }
  attachDeviceDocker(machineId: string, engineId: string) {
    return this.http.request(
      "/v1/machines/" + path(machineId) + "/device-docker",
      "POST",
      DeviceDockerAttachSchema.parse({ engineId }),
      (value) => parseResponse(DeviceDockerBindingSchema, value),
      { key: randomKey(), retry: false },
    );
  }
}
