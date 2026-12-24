import {
  ControllerAddressInputSchema,
  ControllerAddressSettingsSchema,
  ManagementDenyUpdateSchema,
  type ManagementDenyUpdate,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { randomKey } from "./request.js";
import { AdminSchemas as S } from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

/** Installation identity, management deny policy and Controller address settings. */
export class InventoryInstallationCommands {
  constructor(private readonly http: HttpTransport) {}
  updateNetworkDeny(body: ManagementDenyUpdate, key: string) {
    return this.http.request(
      "/v1/admin/network-deny",
      "PUT",
      ManagementDenyUpdateSchema.parse(body),
      (v) => parseResponse(S.AdminInstallationViewSchema, v),
      { key, retry: false },
    );
  }
  installation() {
    return this.http.request("/v1/admin/installation", "GET", undefined, (v) =>
      parseResponse(S.AdminInstallationViewSchema, v),
    );
  }
  controllerAddress() {
    return this.http.request(
      "/v1/admin/controller-address",
      "GET",
      undefined,
      (value) => parseResponse(ControllerAddressSettingsSchema, value),
    );
  }
  saveControllerAddress(origin: string | null) {
    return this.http.request(
      "/v1/admin/controller-address",
      "PUT",
      ControllerAddressInputSchema.parse({ origin }),
      (value) => parseResponse(ControllerAddressSettingsSchema, value),
      { key: randomKey(), retry: false },
    );
  }
}
