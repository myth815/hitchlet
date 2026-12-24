import {
  PlugInputSchema,
  PlugEditSchema,
  PlugBindingSchema,
  PlugAbandonSchema,
  PlugRemovalSchema,
  PlugListSchema,
  PlugDiscoverySchema,
  PlugScanSchema,
  PlugScanSettingsSchema,
  PlugScanSiteSchema,
  PlugScanSettingsViewSchema,
  type PlugScanSettings,
  type PlugInput,
  type PlugBinding,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { randomKey } from "./request.js";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

export function parsePlugScanSubnets(value: string): string[] | undefined {
  const result = PlugScanSettingsSchema.shape.subnets.safeParse(
    value
      .trim()
      .split(/[\s,，]+/)
      .filter(Boolean),
  );
  return result.success ? (result.data ?? undefined) : undefined;
}

/** Smart-plug discovery, settings, registration and bindings. */
export class InventoryPlugsCommands {
  constructor(private readonly http: HttpTransport) {}
  smartPlugs(machineId?: string) {
    return this.http.request(
      "/v1/private-cloud/smart-plugs" +
        (machineId ? "?machineId=" + path(machineId) : ""),
      "GET",
      undefined,
      (v) => parseResponse(PlugListSchema, v),
    );
  }
  plugScanSettings(siteId = "local") {
    const site = PlugScanSiteSchema.parse({ siteId });
    return this.http.request(
      "/v1/private-cloud/smart-plugs/scan-settings?siteId=" +
        encodeURIComponent(site.siteId),
      "GET",
      undefined,
      (v) => parseResponse(PlugScanSettingsViewSchema, v),
    );
  }
  updatePlugScanSettings(settings: PlugScanSettings) {
    return this.http.request(
      "/v1/private-cloud/smart-plugs/scan-settings",
      "PUT",
      PlugScanSettingsSchema.parse(settings),
      (v) => parseResponse(PlugScanSettingsViewSchema, v),
      { key: randomKey(), retry: false },
    );
  }
  discoverPlugs(input: { siteId?: string; address?: string } = {}) {
    return this.http.request(
      "/v1/private-cloud/smart-plugs/discover",
      "POST",
      PlugScanSchema.parse(input),
      (v) => parseResponse(PlugDiscoverySchema, v),
      { key: randomKey(), retry: false },
    );
  }
  private plugWrite(url: string, method: "POST" | "PUT", input: object) {
    return this.http.request(
      url,
      method,
      input,
      (v) => parseResponse(PlugListSchema, v),
      { key: randomKey(), retry: false },
    );
  }
  registerPlug(input: PlugInput) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs",
      "POST",
      PlugInputSchema.parse(input),
    );
  }
  editPlug(
    id: string,
    input: Omit<PlugInput, "siteId" | "deviceId" | "provider">,
  ) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs/" + path(id),
      "PUT",
      PlugEditSchema.parse(input),
    );
  }
  refreshPlug(id: string) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs/" + path(id) + "/refresh",
      "POST",
      {},
    );
  }
  removePlug(id: string, expectedBindingId: string | null) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs/" + path(id) + "/remove",
      "POST",
      PlugRemovalSchema.parse({ expectedBindingId }),
    );
  }
  abandonPlug(id: string, bindingId: string, operationId: string) {
    return this.plugWrite(
      "/v1/private-cloud/smart-plugs/" + path(id) + "/abandon",
      "POST",
      PlugAbandonSchema.parse({ bindingId, operationId }),
    );
  }
  bindPlug(machineId: string, input: PlugBinding) {
    return this.plugWrite(
      "/v1/machines/" + path(machineId) + "/smart-plug",
      "PUT",
      PlugBindingSchema.parse(input),
    );
  }
}
