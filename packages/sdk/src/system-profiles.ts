import {
  LeaseMonitoringHistorySchema,
  SystemProfileSettingsSchema,
  SystemProfileStatusSchema,
  type SystemProfileScope,
  type SystemProfileSettings,
} from "@hitchlet/contracts/lease-monitoring";
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import { queryString, type HttpTransport } from "./transport.js";

/** Administrator access to the Ubuntu system or to its registered Docker daemon. */
export class SystemProfilesClient {
  public constructor(private readonly http: HttpTransport) {}

  public status(scope: SystemProfileScope, id: string) {
    return this.http.request(this.path(scope, id), "GET", undefined, (value) =>
      parseResponse(SystemProfileStatusSchema, value),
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
      readRequest(SystemProfileSettingsSchema, settings),
      (value) => parseResponse(SystemProfileStatusSchema, value),
      { key: randomKey(), retry: false },
    );
  }

  public history(
    scope: SystemProfileScope,
    id: string,
    since: number,
    until: number,
  ) {
    return this.http.request(
      this.path(scope, id) + "/samples" + queryString({ since, until }),
      "GET",
      undefined,
      (value) => parseResponse(LeaseMonitoringHistorySchema, value),
    );
  }

  private path(scope: SystemProfileScope, id: string): string {
    return "/v1/admin/system-profiles/" + scope + "/" + encodeURIComponent(id);
  }
}
