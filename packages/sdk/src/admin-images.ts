import { parseResponse } from "./response.js";
import {
  AdminSchemas,
  type AdminImageValidationRequest,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

/** Image version reads, validation lifecycle and publication/alias changes. */
export class AdminImagesCommands {
  constructor(private readonly http: HttpTransport) {}
  imageVersions(isCancelled?: () => boolean) {
    return this.http.request(
      "/v1/admin/image-versions",
      "GET",
      undefined,
      (v) =>
        parseResponse(AdminSchemas.AdminImageVersionSummarySchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  draftVersion(id: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/admin/image-versions/${encodeURIComponent(id)}`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.DraftVersionViewSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  validationHistory(versionId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/admin/image-versions/${encodeURIComponent(versionId)}/validations`,
      "GET",
      undefined,
      (v) =>
        parseResponse(AdminSchemas.AdminValidationHistoryItemSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  imageAliases(imageId: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/admin/images/${encodeURIComponent(imageId)}/aliases`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.AdminImageAliasViewSchema.array(), v),
      isCancelled ? { isCancelled } : {},
    );
  }
  cacheOperationReceipt(
    nodeId: string,
    operationId: string,
    isCancelled?: () => boolean,
  ) {
    return this.http.request(
      `/v1/nodes/${encodeURIComponent(nodeId)}/image-cache/operations/${encodeURIComponent(operationId)}`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.AdminCacheOperationReceiptSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  scheduleValidation(
    versionId: string,
    body: AdminImageValidationRequest,
    key: string,
    isCancelled?: () => boolean,
  ) {
    const request = AdminSchemas.ImageValidationRequestSchema.parse(body);
    return this.http.request(
      `/v1/image-versions/${encodeURIComponent(versionId)}/validate`,
      "POST",
      request,
      (v) => parseResponse(AdminSchemas.ValidationScheduleReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  validation(id: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/image-validations/${encodeURIComponent(id)}`,
      "GET",
      undefined,
      (v) => parseResponse(AdminSchemas.AdminValidationViewSchema, v),
      isCancelled ? { isCancelled } : {},
    );
  }
  cancelValidation(id: string, key: string, isCancelled?: () => boolean) {
    return this.http.request(
      `/v1/image-validations/${encodeURIComponent(id)}/cancel`,
      "POST",
      {},
      (v) => parseResponse(AdminSchemas.AdminValidationViewSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  publish(
    versionId: string,
    expectedEntityVersion: number,
    key: string,
    isCancelled?: () => boolean,
  ) {
    const body = AdminSchemas.ImagePublishRequestSchema.parse({
      expectedEntityVersion,
    });
    return this.http.request(
      `/v1/image-versions/${encodeURIComponent(versionId)}/publish`,
      "POST",
      body,
      (v) => parseResponse(AdminSchemas.ImagePublishReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
  setAlias(
    imageId: string,
    alias: string,
    versionId: string,
    expectedVersion: number,
    key: string,
    isCancelled?: () => boolean,
  ) {
    const body = AdminSchemas.ImageAliasRequestSchema.parse({
      versionId,
      expectedVersion,
    });
    return this.http.request(
      `/v1/images/${encodeURIComponent(imageId)}/aliases/${encodeURIComponent(AdminSchemas.ImageAliasNameSchema.parse(alias))}`,
      "PUT",
      body,
      (v) => parseResponse(AdminSchemas.ImageAliasReceiptSchema, v),
      { key, retry: false, ...(isCancelled ? { isCancelled } : {}) },
    );
  }
}
