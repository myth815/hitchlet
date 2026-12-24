import { parseResponse } from "./response.js";
import {
  AdminSchemas,
  type ProfileGrantRevokeRequest,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

/** Profile revisions and explicit grant revocation preview/execution. */
export class AdminAuthorizationCommands {
  constructor(private readonly http: HttpTransport) {}
  profileRevisions(
    kind: "network" | "storage",
    profileId: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/${kind}-profiles/${encodeURIComponent(profileId)}/revisions`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.ProfileRevisionViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  /** Read-only preview does not lock the impact set. Execution checks it again. */
  previewGrantRevocation(
    body: ProfileGrantRevokeRequest,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      "/v1/admin/profile-grants/revoke/preview",
      "POST",
      AdminSchemas.ProfileGrantRevokeRequestSchema.parse(body),
      (v) => parseResponse(AdminSchemas.RevocationImpactSchema, v),
      {
        key: crypto.randomUUID(),
        retry: false,
        ...(isCancelled ? { isCancelled } : {}),
      },
    );
  }
  /** Persists a permanent fence and termination intents; does not await native cleanup. */
  revokeGrants(
    body: ProfileGrantRevokeRequest,
    key: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      "/v1/admin/profile-grants/revoke",
      "POST",
      AdminSchemas.ProfileGrantRevokeRequestSchema.parse(body),
      (v) => parseResponse(AdminSchemas.ProfileGrantRevocationSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  networkProfiles(isCancelled?: () => boolean) {
    return this.http.request(
      "/v1/network-profiles",
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.AdminProfileViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
}
