import { parseResponse } from "./response.js";
import {
  AdminSchemas as S,
  type NetworkProfileInput,
  type NetworkProfileRevisionInput,
  type StorageProfileInput,
  type StorageProfileRevisionInput,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Network and storage profile creation and revision writes. */
export class InventoryProfilesCommands {
  constructor(private readonly http: HttpTransport) {}
  storageProfiles() {
    return this.http.request("/v1/storage-profiles", "GET", undefined, (v) =>
      parseResponse(S.AdminProfileViewSchema.array(), v),
    );
  }
  createNetwork(body: NetworkProfileInput, key: string) {
    return this.http.request(
      "/v1/network-profiles",
      "POST",
      S.NetworkProfileInputSchema.parse(body),
      (v) => parseResponse(S.ProfileWriteReceiptSchema, v),
      { key, retry: false },
    );
  }
  reviseNetwork(
    id: string,
    body: NetworkProfileRevisionInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.http.request(
      `/v1/network-profiles/${path(id)}/revisions`,
      "POST",
      S.NetworkProfileRevisionSchema.parse(body),
      (v) => parseResponse(S.ProfileWriteReceiptSchema, v),
      { key, expectedVersion, retry: false },
    );
  }
  createStorage(body: StorageProfileInput, key: string) {
    return this.http.request(
      "/v1/storage-profiles",
      "POST",
      S.StorageProfileInputSchema.parse(body),
      (v) => parseResponse(S.ProfileWriteReceiptSchema, v),
      { key, retry: false },
    );
  }
  reviseStorage(
    id: string,
    body: StorageProfileRevisionInput,
    expectedVersion: number,
    key: string,
  ) {
    return this.http.request(
      `/v1/storage-profiles/${path(id)}/revisions`,
      "POST",
      S.StorageProfileRevisionSchema.parse(body),
      (v) => parseResponse(S.ProfileWriteReceiptSchema, v),
      { key, expectedVersion, retry: false },
    );
  }
}
