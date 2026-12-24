import {
  LeaseMonitoringSettingsSchema,
  LeaseMonitoringSchema,
  LeaseMonitoringHistorySchema,
  type LeaseMonitoringSettings,
} from "@hitchlet/contracts/lease-monitoring";
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import { queryString, type HttpTransport } from "./transport.js";

/** Reads and updates a Ticket's Lease monitoring through the public API. */
export class LeaseMonitoringClient {
  public constructor(private readonly http: HttpTransport) {}

  public read(ticketId: string) {
    return this.http.request(this.path(ticketId), "GET", undefined, (value) =>
      parseResponse(LeaseMonitoringSchema, value),
    );
  }

  public configure(ticketId: string, settings: LeaseMonitoringSettings) {
    return this.http.request(
      this.path(ticketId),
      "PUT",
      readRequest(LeaseMonitoringSettingsSchema, settings),
      (value) => parseResponse(LeaseMonitoringSchema, value),
      { key: randomKey(), ticketId, retry: false },
    );
  }

  public history(ticketId: string, since: number, until: number) {
    return this.http.request(
      this.path(ticketId) + "/samples" + queryString({ since, until }),
      "GET",
      undefined,
      (value) => parseResponse(LeaseMonitoringHistorySchema, value),
    );
  }

  private path(ticketId: string): string {
    return "/v1/tickets/" + encodeURIComponent(ticketId) + "/monitoring";
  }
}
