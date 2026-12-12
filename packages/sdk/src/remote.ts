import {
  DisableRemoteDesktopSchema,
  EnableRemoteDesktopSchema,
  LeaseRemoteChangeSchema,
  LeaseRemoteStatusSchema,
  type DesktopPack,
  type LeaseDesktopProtocol,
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
      {
        key: randomKey(),
        retry: false,
        ...(input.desktop
          ? { timeoutMilliseconds: 540000 }
          : input.kind === "lease" && input.protocol === "ssh"
            ? { timeoutMilliseconds: 270000 }
            : {}),
      },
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

  enableDesktop(machineId: string, desktop?: DesktopPack) {
    return this.http.request(
      "/v1/admin/devices/" + encodeURIComponent(machineId) + "/remote-desktop",
      "POST",
      EnableRemoteDesktopSchema.parse({ desktop }),
      (body) => RemoteDesktopStatusSchema.parse(body),
      { key: randomKey(), retry: false, timeoutMilliseconds: 250000 },
    );
  }

  disableDesktop(machineId: string, desktop: DesktopPack) {
    const query = new URLSearchParams(
      DisableRemoteDesktopSchema.parse({ desktop }),
    );
    return this.http.request(
      "/v1/admin/devices/" +
        encodeURIComponent(machineId) +
        "/remote-desktop?" +
        query,
      "DELETE",
      undefined,
      (body) => ConfiguredDesktopSchema.parse(body),
      { retry: false },
    );
  }

  leaseServices(ticketId: string) {
    return this.http.request(
      "/v1/tickets/" + encodeURIComponent(ticketId) + "/remote-services",
      "GET",
      undefined,
      (body) => LeaseRemoteStatusSchema.parse(body),
    );
  }

  changeLeaseService(
    ticketId: string,
    protocol: LeaseDesktopProtocol,
    enabled: boolean,
    desktop?: DesktopPack,
  ) {
    return this.http.request(
      "/v1/tickets/" + encodeURIComponent(ticketId) + "/remote-services",
      "PUT",
      LeaseRemoteChangeSchema.parse({ protocol, enabled, desktop }),
      (body) => LeaseRemoteStatusSchema.parse(body),
      { key: randomKey(), retry: false, timeoutMilliseconds: 270000 },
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
