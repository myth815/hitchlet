import {
  HostEnrollmentOriginSchema,
  HostEnrollmentSetupSchema,
  HostRetirementRequestSchema,
  HostRetirementSchema,
  HostRetirementsSchema,
  type HostRetirementMode,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import { randomKey } from "./request.js";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Validates a command's Controller address using the same origin contract as enrollment. */
export function parseHostEnrollmentOrigin(value: string): string | undefined {
  const result = HostEnrollmentOriginSchema.safeParse(value.trim());
  return result.success ? new URL(result.data).origin : undefined;
}

/** Direct host enrollment setup and retirement actions. */
export class InventoryHostCommands {
  constructor(private readonly http: HttpTransport) {}
  /** Reads the reusable platform scripts for direct host registration. */
  hostEnrollmentSetup() {
    return this.http.request(
      "/v1/host-enrollments/setup",
      "GET",
      undefined,
      (value) => parseResponse(HostEnrollmentSetupSchema, value),
    );
  }
  /** Lists SSH enrollment and retirement records visible to the administrator. */
  hostRetirements() {
    return this.http.request(
      "/v1/host-retirements",
      "GET",
      undefined,
      (value) => parseResponse(HostRetirementsSchema, value),
    );
  }
  /** Stops admitting new work and either drains or detaches the managed host. */
  retireHost(machineId: string, mode: HostRetirementMode) {
    return this.http.request(
      "/v1/machines/" + path(machineId) + "/retire",
      "POST",
      HostRetirementRequestSchema.parse({ mode }),
      (value) => parseResponse(HostRetirementSchema, value),
      { key: randomKey(), retry: false },
    );
  }
}
