import {
  LeaseMonitoringSettingsSchema,
  LeaseMonitoringSchema,
  LeaseMonitoringHistorySchema,
  type LeaseMonitoringSettings,
} from "@hitchlet/contracts/lease-monitoring";
import { randomKey } from "./request.js";
import type { HttpTransport } from "./transport.js";

/** Reads and updates a Ticket's Lease monitoring through the public API. */
export class LeaseMonitoringClient {
  public constructor(private readonly http: HttpTransport) {}

  public read(ticketId: string) {
    return this.http.request(this.path(ticketId), "GET", undefined, (value) =>
      LeaseMonitoringSchema.parse(value),
    );
  }

  public configure(ticketId: string, settings: LeaseMonitoringSettings) {
    return this.http.request(
      this.path(ticketId),
      "PUT",
      LeaseMonitoringSettingsSchema.parse(settings),
      (value) => LeaseMonitoringSchema.parse(value),
      { key: randomKey(), ticketId, retry: false },
    );
  }

  public history(ticketId: string, since: number, until: number) {
    const query = new URLSearchParams({
      since: String(since),
      until: String(until),
    });
    return this.http.request(
      this.path(ticketId) + "/samples?" + query,
      "GET",
      undefined,
      (value) => LeaseMonitoringHistorySchema.parse(value),
    );
  }

  private path(ticketId: string): string {
    return "/v1/tickets/" + encodeURIComponent(ticketId) + "/monitoring";
  }
}
