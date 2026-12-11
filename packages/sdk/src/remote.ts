import {
  EnableRemoteDesktopSchema,
  OpenRemoteSessionSchema,
  RemoteDesktopStatusSchema,
  ConfiguredDesktopSchema,
  RemoteSessionSchema,
  RemoteTargetsSchema,
  type OpenRemoteSession,
} from "@hitchlet/contracts";
import { randomKey } from "./request.js";
import type { HttpTransport } from "./transport.js";

const path = "/v1/remote/sessions";

export class RemoteClient {
  constructor(private readonly http: HttpTransport) {}

  targets() {
    return this.http.request("/v1/remote/targets", "GET", undefined, (body) =>
      RemoteTargetsSchema.parse(body),
    );
  }

  open(input: OpenRemoteSession) {
    return this.http.request(
      path,
      "POST",
      OpenRemoteSessionSchema.parse(input),
      (body) => RemoteSessionSchema.parse(body),
      { key: randomKey(), retry: false },
    );
  }

  async desktopProtocol(machineId: string) {
    return (await this.desktopConfiguration(machineId)).protocol;
  }

  desktopConfiguration(machineId: string) {
    return this.http.request(
      "/v1/admin/devices/" + encodeURIComponent(machineId) + "/remote-desktop",
      "GET",
      undefined,
      (body) => ConfiguredDesktopSchema.parse(body),
    );
  }

  enableDesktop(machineId: string) {
    return this.http.request(
      "/v1/admin/devices/" + encodeURIComponent(machineId) + "/remote-desktop",
      "POST",
      EnableRemoteDesktopSchema.parse({}),
      (body) => RemoteDesktopStatusSchema.parse(body),
      { key: randomKey(), retry: false, timeoutMilliseconds: 250000 },
    );
  }

  close(id: string) {
    return this.http.request(
      path + "/" + encodeURIComponent(id),
      "DELETE",
      undefined,
      () => undefined,
      { retry: false, allowEmptyResponse: true },
    );
  }
}
