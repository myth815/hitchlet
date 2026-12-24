import { parseResponse } from "./response.js";
import {
  HyperVUbuntuDockerRequestSchema,
  HyperVUbuntuRequestSchema,
  HyperVUbuntuViewSchema,
  type HyperVUbuntuDockerRequest,
  type HyperVUbuntuRequest,
} from "@hitchlet/contracts/admin";
import type { HttpTransport } from "./transport.js";

function hypervUbuntuPath(allocationId: string): string {
  return "/v1/infrastructure/hyperv-ubuntu/" + encodeURIComponent(allocationId);
}

/** Platform-owned Ubuntu Hyper-V allocation actions over the shared controller schemas. */
export class AdminHyperVUbuntuCommands {
  constructor(private readonly http: HttpTransport) {}
  /** Request an Ubuntu VM as the Hitchlet Consumer with a stable allocation ID. */
  prepareHyperVUbuntu(allocationId: string, input: HyperVUbuntuRequest) {
    return this.http.request(
      hypervUbuntuPath(allocationId),
      "PUT",
      HyperVUbuntuRequestSchema.parse(input),
      (value) => parseResponse(HyperVUbuntuViewSchema, value),
      { key: `hyperv-ubuntu:${allocationId}:prepare` },
    );
  }
  /** Read provisioning, root claim, child pool and release progress. */
  hyperVUbuntu(allocationId: string) {
    return this.http.request(
      hypervUbuntuPath(allocationId),
      "GET",
      undefined,
      (value) => parseResponse(HyperVUbuntuViewSchema, value),
    );
  }
  /**
   * Attaches the verified guest Engine over native SSH.
   * @param allocationId - Platform Ubuntu environment that owns the daemon.
   * @param input - Child name and system reserve.
   * @returns The parent environment and its delegated Docker capacity.
   */
  attachHyperVUbuntuDocker(
    allocationId: string,
    input: HyperVUbuntuDockerRequest,
  ) {
    return this.http.request(
      hypervUbuntuPath(allocationId) + "/docker-runtime",
      "PUT",
      HyperVUbuntuDockerRequestSchema.parse(input),
      (value) => parseResponse(HyperVUbuntuViewSchema, value),
      { key: `hyperv-ubuntu:${allocationId}:attach` },
    );
  }
  /** Drain the reported child pool and request native release of its parent. */
  releaseHyperVUbuntu(allocationId: string) {
    return this.http.request(
      hypervUbuntuPath(allocationId) + "/release",
      "POST",
      {},
      (value) => parseResponse(HyperVUbuntuViewSchema, value),
      { key: `hyperv-ubuntu:${allocationId}:release` },
    );
  }
}
