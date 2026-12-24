import { parseResponse } from "./response.js";
import {
  AdminSchemas as S,
  type ImageDraftInput,
  type ImageVersionDraftInput,
  type DraftArtifactInput,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";
const path = encodeURIComponent;

/** Image draft/version/artifact registration and node cache operations. */
export class InventoryImagesCommands {
  constructor(private readonly http: HttpTransport) {}
  createDraft(body: ImageDraftInput, key: string) {
    return this.http.request(
      "/v1/images",
      "POST",
      S.ImageDraftSchema.parse(body),
      (v) => parseResponse(S.DraftCreationReceiptSchema, v),
      { key, retry: false },
    );
  }
  createVersion(id: string, body: ImageVersionDraftInput, key: string) {
    return this.http.request(
      `/v1/images/${path(id)}/versions`,
      "POST",
      S.ImageVersionDraftSchema.parse(body),
      (v) => parseResponse(S.DraftCreationReceiptSchema, v),
      { key, retry: false },
    );
  }
  addArtifact(id: string, body: DraftArtifactInput, key: string) {
    return this.http.request(
      `/v1/image-versions/${path(id)}/artifacts`,
      "POST",
      S.DraftArtifactSchema.parse(body),
      (v) => parseResponse(S.ArtifactReceiptSchema, v),
      { key, retry: false },
    );
  }
  prewarm(nodeId: string, artifactId: string, key: string) {
    return this.http.request(
      `/v1/nodes/${path(nodeId)}/image-cache/prewarm`,
      "POST",
      S.CacheArtifactSchema.parse({ artifactId }),
      (v) => parseResponse(S.CachePlanReceiptSchema, v),
      { key, retry: false },
    );
  }
  evict(nodeId: string, artifactId: string, key: string) {
    return this.http.request(
      `/v1/nodes/${path(nodeId)}/image-cache/gc`,
      "POST",
      S.CacheArtifactSchema.parse({ artifactId }),
      (v) => parseResponse(S.CachePlanReceiptSchema, v),
      { key, retry: false },
    );
  }
}
