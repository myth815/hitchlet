import {
  DeviceInventorySchema,
  DeviceConnectionDeclarationSchema,
  DeviceConnectionViewSchema,
  DeviceSshEnrollmentSchema,
  DeviceSshEnrollmentResultSchema,
  type DeviceSshEnrollment,
  DeviceDialAddressSchema,
  type DeviceConnectionDeclaration,
  DeviceDockerAttachSchema,
  DeviceDockerBindingSchema,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { randomKey } from "./request.js";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Read a declaration exported by an installed device without putting its credential into an error. */
export function parseDeviceConnectionDeclaration(
  text: string,
): DeviceConnectionDeclaration {
  try {
    return DeviceConnectionDeclarationSchema.parse(JSON.parse(text.trim()));
  } catch {
    throw new Error("Invalid device connection declaration");
  }
}

/** Enrolled device facts, management connections and Docker engine attachment. */
export class InventoryDevicesCommands {
  constructor(private readonly http: HttpTransport) {}
  enrollOverSsh(input: DeviceSshEnrollment) {
    return this.http.request(
      "/v1/host-enrollments/ssh",
      "POST",
      DeviceSshEnrollmentSchema.parse(input),
      (value) => parseResponse(DeviceSshEnrollmentResultSchema, value),
      { key: randomKey(), retry: false, timeoutMilliseconds: 130_000 },
    );
  }

  deviceConnections() {
    return this.http.request(
      "/v1/host-enrollments/device-connections",
      "GET",
      undefined,
      (value) => parseResponse(DeviceDialAddressSchema.array(), value),
    );
  }
  saveDeviceConnection(declaration: DeviceConnectionDeclaration) {
    const { identity, ...settings } =
      DeviceConnectionDeclarationSchema.parse(declaration);
    return this.http.request(
      "/v1/host-enrollments/device-connections/" + path(identity),
      "PUT",
      settings,
      (value) => parseResponse(DeviceConnectionViewSchema, value),
      { key: randomKey(), retry: false },
    );
  }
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
