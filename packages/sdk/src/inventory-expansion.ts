import {
  PublicCloudAccountSchema,
  PublicCloudAccountsViewSchema,
  SavePublicCloudAccountSchema,
  type PublicCloudAccount,
  type PublicCloudAccountsView,
  type SavePublicCloudAccount,
} from "@hitchlet/contracts/admin";
import { parseResponse } from "./response.js";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Public cloud account configuration used by cloud expansion. */
export class InventoryExpansionCommands {
  constructor(private readonly http: HttpTransport) {}
  /** Reads cloud configuration and available provider adapters. */
  cloudAccounts(): Promise<PublicCloudAccountsView> {
    return this.http.request("/v1/cloud-accounts", "GET", undefined, (value) =>
      parseResponse(PublicCloudAccountsViewSchema, value),
    );
  }
  /** Saves a cloud account without placing its credentials in prepared request storage. */
  saveCloudAccount(
    id: string,
    body: SavePublicCloudAccount,
  ): Promise<PublicCloudAccount> {
    return this.http.request(
      "/v1/cloud-accounts/" + path(id),
      "PUT",
      SavePublicCloudAccountSchema.parse(body),
      (value) => parseResponse(PublicCloudAccountSchema, value),
      { key: `public-cloud:${id}:${body.version}`, retry: false },
    );
  }
}
