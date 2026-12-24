import { parseResponse } from "./response.js";
import {
  DiagnosticsSchema,
  SystemHealthSchema,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

/** Safe operational diagnostics and capacity gate reads. */
export class AdminSystemCommands {
  constructor(private readonly http: HttpTransport) {}
  /** Deliberately limited to operational summaries; no tokens, source paths, raw sessions or secret files. */
  diagnostics() {
    return this.http.request("/v1/system/diagnostics", "GET", undefined, (v) =>
      parseResponse(DiagnosticsSchema, v),
    );
  }
  /** Reads local and Runtime capacity gates without initiating maintenance work. */
  systemHealth() {
    return this.http.request("/v1/system/health", "GET", undefined, (v) =>
      parseResponse(SystemHealthSchema, v),
    );
  }
}
