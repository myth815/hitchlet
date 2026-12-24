import {
  VmEngineSetupViewSchema,
  VmEngineSetupReceiptSchema,
  type VmEngineSetupView,
  type VmEngineSetupReceipt,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { randomKey } from "./request.js";
import {
  AdminSchemas as S,
  type TartConnectionInput,
  type HyperVConnectionInput,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Provider connections, VM engine setup, device transports and discovery operations. */
export class InventoryConnectionsCommands {
  constructor(private readonly http: HttpTransport) {}
  connections() {
    return this.http.request(
      "/v1/provider-connections",
      "GET",
      undefined,
      (v) => parseResponse(S.ProviderConnectionViewSchema.array(), v),
    );
  }
  /** Reads the native engine setup before connecting a VM Runtime. */
  vmEngineSetup(machineId: string): Promise<VmEngineSetupView> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/vm-engine-setup`,
      "GET",
      undefined,
      (value) => parseResponse(VmEngineSetupViewSchema, value),
    );
  }

  /** Continues the native setup on this system's enrolled device. */
  prepareVmEngine(machineId: string): Promise<VmEngineSetupReceipt> {
    return this.http.request(
      `/v1/machines/${path(machineId)}/vm-engine-setup`,
      "POST",
      {},
      (value) => parseResponse(VmEngineSetupReceiptSchema, value),
      { key: `vm-engine-setup:${machineId}`, retry: false },
    );
  }

  vmDeviceTransports(machineId: string) {
    return this.http.request(
      `/v1/machines/${path(machineId)}/vm-device-transports`,
      "GET",
      undefined,
      (value) => parseResponse(S.VmDeviceTransportsSchema, value),
    );
  }
  switchVmDeviceTransport(
    connectionId: string,
    machineId: string,
    key = randomKey(),
  ) {
    return this.http.request(
      `/v1/provider-connections/${path(connectionId)}/device-transport`,
      "POST",
      S.VmDeviceTransportInputSchema.parse({ machineId }),
      (value) => parseResponse(S.VmDeviceTransportReceiptSchema, value),
      { key, retry: false },
    );
  }
  adoptVmDeviceTransport(
    connectionId: string,
    machineId: string,
    enrollmentId: string,
  ) {
    return this.http.request(
      `/v1/provider-connections/${path(connectionId)}/device-transport`,
      "POST",
      S.VmDeviceTransportInputSchema.parse({
        machineId,
        adoptEnrollmentId: enrollmentId,
      }),
      (value) => parseResponse(S.VmDeviceTransportReceiptSchema, value),
      { key: randomKey(), retry: false },
    );
  }
  discoverTart(body: TartConnectionInput, key: string) {
    return this.http.request(
      "/v1/provider-connections",
      "POST",
      S.TartConnectionInputSchema.parse(body),
      (v) => parseResponse(S.ProviderOperationReceiptSchema, v),
      { key, retry: false },
    );
  }
  discoverHyperV(body: HyperVConnectionInput, key: string) {
    return this.http.request(
      "/v1/provider-connections",
      "POST",
      S.HyperVConnectionInputSchema.parse(body),
      (v) => parseResponse(S.ProviderOperationReceiptSchema, v),
      { key, retry: false },
    );
  }
  discovery(id: string) {
    return this.http.request(
      `/v1/provider-discovery/${path(id)}`,
      "GET",
      undefined,
      (v) => parseResponse(S.ProviderOperationReceiptSchema, v),
    );
  }
  retryDiscovery(id: string, key: string) {
    return this.http.request(
      `/v1/provider-discovery/${path(id)}/retry`,
      "POST",
      {},
      (v) => parseResponse(S.ProviderOperationReceiptSchema, v),
      { key, retry: false },
    );
  }
}
