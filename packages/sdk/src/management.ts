import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import {
  ManagementSchemas as S,
  type ConsumerInput,
  type ConsumerUpdate,
  type ManagementTicketQuery,
  type OperationRetry,
  type AdmissionUpdate,
  type AdminCommandReview,
} from "@hitchlet/contracts/admin";
import {
  TicketViewSchema,
  RevokeRequestSchema,
  type RevokeRequest,
} from "@hitchlet/contracts";
import { queryString, type HttpTransport } from "./transport.js";
const path = encodeURIComponent;
/** Actor-scoped management queries. Operator visibility is checked again by the controller for every write. */
export class ManagementCommands {
  constructor(private readonly http: HttpTransport) {}
  overview() {
    return this.http.request("/v1/admin/overview", "GET", undefined, (v) =>
      parseResponse(S.ManagementOverviewSchema, v),
    );
  }
  tickets(query: ManagementTicketQuery = {}) {
    const q = readRequest(S.ManagementTicketQuerySchema, query);
    return this.http.request(
      `/v1/admin/tickets${queryString(q)}`,
      "GET",
      undefined,
      (v) => parseResponse(S.ManagementTicketPageSchema, v),
    );
  }
  ticket(id: string) {
    return this.http.request(
      `/v1/admin/tickets/${path(id)}`,
      "GET",
      undefined,
      (v) => parseResponse(TicketViewSchema, v),
    );
  }
  timeline(id: string) {
    return this.http.request(
      `/v1/admin/tickets/${path(id)}/timeline`,
      "GET",
      undefined,
      (v) => parseResponse(S.ManagementTimelineSchema, v),
    );
  }
  operations() {
    return this.http.request("/v1/admin/operations", "GET", undefined, (v) =>
      parseResponse(S.ManagementOperationSchema.array(), v),
    );
  }
  retryOperation(id: string, body: OperationRetry, key: string) {
    return this.http.request(
      `/v1/admin/operations/${path(id)}/retry`,
      "POST",
      readRequest(S.OperationRetrySchema, body),
      (v) => parseResponse(S.ManagementOperationSchema, v),
      { key, retry: false },
    );
  }
  revoke(id: string, body: RevokeRequest, key: string) {
    return this.http.request(
      `/v1/tickets/${path(id)}/revoke`,
      "POST",
      readRequest(RevokeRequestSchema, body),
      (v) => parseResponse(TicketViewSchema, v),
      { key, retry: false },
    );
  }
  admission(
    kind: "nodes" | "machines",
    id: string,
    body: AdmissionUpdate,
    key: string,
  ) {
    return this.http.request(
      `/v1/${kind}/${path(id)}/admission`,
      "PUT",
      readRequest(S.AdmissionUpdateSchema, body),
      (v) => parseResponse(S.VersionReceiptSchema, v),
      { key, retry: false },
    );
  }
  consumers() {
    return this.http.request("/v1/admin/consumers", "GET", undefined, (v) =>
      parseResponse(S.ConsumerViewSchema.array(), v),
    );
  }
  createConsumer(body: ConsumerInput, key: string) {
    return this.http.request(
      "/v1/admin/consumers",
      "POST",
      readRequest(S.ConsumerInputSchema, body),
      (v) => parseResponse(S.ConsumerViewSchema, v),
      { key, retry: false },
    );
  }
  updateConsumer(id: string, body: ConsumerUpdate, key: string) {
    return this.http.request(
      `/v1/admin/consumers/${path(id)}`,
      "PUT",
      readRequest(S.ConsumerUpdateSchema, body),
      (v) => parseResponse(S.ConsumerViewSchema, v),
      { key, retry: false },
    );
  }
  /** One-time bearer: never retried, journalled or persisted by the SDK. Read metadata before issuing a replacement after an unknown response. */
  issueCredential(consumerId: string, key: string = randomKey()) {
    return this.http.request(
      "/v1/admin/credentials",
      "POST",
      readRequest(S.IssueCredentialSchema, { consumerId }),
      (v) => parseResponse(S.IssuedCredentialSchema, v),
      { key, retry: false },
    );
  }
  policies() {
    return this.http.request("/v1/admin/policies", "GET", undefined, (v) =>
      parseResponse(S.LifecyclePolicyViewSchema.array(), v),
    );
  }
  createPolicy(name: string, key: string) {
    return this.http.request(
      "/v1/admin/policies",
      "POST",
      readRequest(S.LifecyclePolicyInputSchema, { name }),
      (v) => parseResponse(S.LifecyclePolicyViewSchema, v),
      { key, retry: false },
    );
  }
  updatePolicy(id: string, name: string, expectedVersion: number, key: string) {
    return this.http.request(
      `/v1/admin/policies/${path(id)}`,
      "PUT",
      readRequest(S.LifecyclePolicyUpdateSchema, { name, expectedVersion }),
      (v) => parseResponse(S.LifecyclePolicyViewSchema, v),
      { key, retry: false },
    );
  }
  retire(
    id: string,
    expectedEntityVersion: number,
    reason: string,
    key: string,
  ) {
    return this.http.request(
      `/v1/admin/image-versions/${path(id)}/retire`,
      "POST",
      readRequest(S.ImageRetireSchema, { expectedEntityVersion, reason }),
      (v) => parseResponse(S.VersionReceiptSchema, v),
      { key, retry: false },
    );
  }
  commandReceipts() {
    return this.http.request("/v1/admin/commands", "GET", undefined, (v) =>
      parseResponse(S.AdminCommandReceiptSchema.array(), v),
    );
  }
  /** Records investigation, never turns an unknown operation into success or releases its Claim. */
  reviewCommand(body: AdminCommandReview) {
    return this.http.request(
      "/v1/admin/commands/review",
      "POST",
      readRequest(S.AdminCommandReviewSchema, body),
      (v) => parseResponse(S.AdminCommandReceiptSchema, v),
      { key: randomKey(), retry: false },
    );
  }
}
