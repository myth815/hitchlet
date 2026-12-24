import { parseResponse } from "./response.js";
import {
  AdminSchemas,
  type MachineBudgetUpdate,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

/** Host and machine inventory, maintenance holds, budget and device binding. */
export class AdminHostCommands {
  constructor(private readonly http: HttpTransport) {}
  nodes(isCancelled?: () => boolean) {
    return this.http.request(
      "/v1/nodes",
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.NodeViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  machines(isCancelled?: () => boolean) {
    return this.http.request(
      "/v1/machines",
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.MachineDependencyViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  maintenanceHolds(machineId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/maintenance-holds`,
      "GET",
      undefined,
      (v) =>
        parseResponse(AdminSchemas.MaintenanceHoldReceiptSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  maintenanceHold(
    machineId: string,
    holdId: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/maintenance-holds/${encodeURIComponent(holdId)}`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.MaintenanceHoldReceiptSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  acquireMaintenanceHold(
    machineId: string,
    holdId: string,
    body: { reason: string },
    key: string,
    isCancelled?: () => boolean,
  ) {
    const input = AdminSchemas.MaintenanceHoldInputSchema.parse(body);
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/maintenance-holds/${encodeURIComponent(holdId)}`,
      "PUT",
      input,
      (v) => parseResponse(AdminSchemas.MaintenanceHoldReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  releaseMaintenanceHold(
    machineId: string,
    holdId: string,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/maintenance-holds/${encodeURIComponent(holdId)}/release`,
      "POST",
      AdminSchemas.MaintenanceHoldReleaseSchema.parse({}),
      (v) => parseResponse(AdminSchemas.MaintenanceHoldReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  updateMachineBudget(machineId: string, input: MachineBudgetUpdate) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/budget`,
      "PUT",
      AdminSchemas.MachineBudgetUpdateSchema.parse(input),
      (value) => parseResponse(AdminSchemas.MachineBudgetReceiptSchema, value),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  bindMachineDevice(machineId: string, enrollmentId: string) {
    return this.http.request(
      `/v1/machines/${encodeURIComponent(machineId)}/device-binding`,
      "PUT",
      AdminSchemas.MachineDeviceBindingSchema.parse({ enrollmentId }),
      () => undefined,
      { key: crypto.randomUUID(), retry: false },
    );
  }
}
