import { parseResponse } from "./response.js";
import {
  AdmissionPauseSchema,
  BackupCreateSchema,
  BackupListSchema,
  BackupViewSchema,
  RecoveryApprovalSchema,
  SystemHealthSchema,
  type RecoveryApproval,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

/** Backups, admission control and explicit recovery approval. */
export class AdminMaintenanceCommands {
  constructor(private readonly http: HttpTransport) {}
  /** Lists verified online snapshots; restoring requires the offline CLI. */
  backups() {
    return this.http.request("/v1/system/backups", "GET", undefined, (v) =>
      parseResponse(BackupListSchema, v),
    );
  }
  /** Reuse the key after a lost response to retrieve the original backup result. */
  backup(key: string = crypto.randomUUID()) {
    return this.http.request(
      "/v1/system/backups",
      "POST",
      BackupCreateSchema.parse({}),
      (v) => parseResponse(BackupViewSchema, v),
      { key, retry: false },
    );
  }
  /** Stops new requests/reservations/prewarm while preserving cleanup and renewals. */
  pauseAdmission(reason: string) {
    return this.http.request(
      "/v1/system/admission/pause",
      "POST",
      AdmissionPauseSchema.parse({ reason }),
      (v) => parseResponse(SystemHealthSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  /** Explicit reopening succeeds only after healthy disk and approved recovery. */
  resumeAdmission(reason: string) {
    return this.http.request(
      "/v1/system/admission/resume",
      "POST",
      AdmissionPauseSchema.parse({ reason }),
      (v) => parseResponse(SystemHealthSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
  /** Approves reconciled or isolated allocations; leaves admission paused for final review. */
  approveRecovery(body: RecoveryApproval) {
    return this.http.request(
      "/v1/system/recovery/approve",
      "POST",
      RecoveryApprovalSchema.parse(body),
      (v) => parseResponse(SystemHealthSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
}
