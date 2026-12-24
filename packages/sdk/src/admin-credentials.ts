import { parseResponse } from "./response.js";
import {
  CredentialListSchema,
  CredentialRotationSchema,
  CredentialReceiptSchema,
  type CredentialRotationRequest,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

/** Administrative credential inspection and one-time rotation. */
export class AdminCredentialsCommands {
  constructor(private readonly http: HttpTransport) {}
  /** Lists only administrative credential metadata; bearer values and hashes never appear. */
  credentials(consumerId?: string) {
    return this.http.request(
      `/v1/system/credentials${consumerId ? `?consumerId=${encodeURIComponent(consumerId)}` : ""}`,
      "GET",
      undefined,
      (v) => parseResponse(CredentialListSchema, v),
    );
  }
  /** One-time token response. A lost response requires explicit administrative recovery, never automatic retry. */
  rotateCredential(body: CredentialRotationRequest) {
    return this.http.request(
      "/v1/system/credentials/rotate",
      "POST",
      CredentialRotationSchema.parse(body),
      (v) => parseResponse(CredentialReceiptSchema, v),
      { key: crypto.randomUUID(), retry: false },
    );
  }
}
