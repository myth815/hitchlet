import {
  LeaseMonitoringHistorySchema,
  SystemProfileSettingsSchema,
  SystemProfileStatusSchema,
  type SystemProfileScope,
  type SystemProfileSettings,
} from "@hitchlet/contracts/lease-monitoring";
import { randomKey } from "./request.js";
import type { HttpTransport } from "./transport.js";

/** Administrator access to the Ubuntu system or to its registered Docker daemon. */
export class SystemProfilesClient {
  public constructor(private readonly http: HttpTransport) {}

  public status(scope: SystemProfileScope, id: string) {
    return this.http.request(this.path(scope, id), "GET", undefined, (value) =>
      SystemProfileStatusSchema.parse(value),
    );
  }

  public configure(
    scope: SystemProfileScope,
    id: string,
    settings: SystemProfileSettings,
  ) {
    return this.http.request(
      this.path(scope, id),
      "PUT",
      SystemProfileSettingsSchema.parse(settings),
      (value) => SystemProfileStatusSchema.parse(value),
      { key: randomKey(), retry: false },
    );
  }

  public history(
    scope: SystemProfileScope,
    id: string,
    since: number,
    until: number,
  ) {
    const query = new URLSearchParams({
      since: String(since),
      until: String(until),
    });
    return this.http.request(
      this.path(scope, id) + "/samples?" + query.toString(),
      "GET",
      undefined,
      (value) => LeaseMonitoringHistorySchema.parse(value),
    );
  }

  private path(scope: SystemProfileScope, id: string): string {
    return "/v1/admin/system-profiles/" + scope + "/" + encodeURIComponent(id);
  }
}
