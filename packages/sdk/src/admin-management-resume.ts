import { parseResponse } from "./response.js";
import {
  PreparedManagementRequestSchema,
  managementRequestContract,
  type PreparedManagementRequest,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

/** Replays a persisted safe management command with its original key and body. */
export class AdminManagementResumeCommands {
  constructor(private readonly http: HttpTransport) {}
  /** Explicit original-body/key replay. One-time credential/access endpoints are rejected by the shared whitelist. */
  resumeManagement(command: PreparedManagementRequest) {
    const parsed = PreparedManagementRequestSchema.parse(command),
      contract = managementRequestContract(parsed.method, parsed.path)!;
    return this.http.request(
      parsed.path,
      parsed.method,
      parsed.body,
      (v) => parseResponse(contract.response, v),
      {
        key: parsed.idempotencyKey,
        retry: false,
        ...(parsed.expectedVersion === undefined
          ? {}
          : { expectedVersion: parsed.expectedVersion }),
      },
    );
  }
}
