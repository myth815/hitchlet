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
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import type { HttpTransport } from "./transport.js";

const path = "/v1/remote/sessions";

export class RemoteClient {
  constructor(private readonly http: HttpTransport) {}

  targets() {
    return this.http.request("/v1/remote/targets", "GET", undefined, (body) =>
      parseResponse(RemoteTargetsSchema, body),
    );
  }

  open(input: OpenRemoteSession) {
    const request = readRequest(OpenRemoteSessionSchema, input);
    return this.http.request(
      path,
      "POST",
      request,
      (body) => parseResponse(RemoteSessionSchema, body),
      {
        key: randomKey(),
        retry: false,
        ...(request.desktop
          ? { timeoutMilliseconds: 540000 }
          : request.kind === "lease" && request.protocol === "ssh"
            ? { timeoutMilliseconds: 270000 }
            : {}),
      },
    );
  }

  async desktopProtocol(machineId: string) {
    return (await this.desktopConfiguration(machineId)).protocol;
  }

  desktopConfiguration(machineId: string) {
    return this.http.request(desktopPath(machineId), "GET", undefined, (body) =>
      parseResponse(ConfiguredDesktopSchema, body),
    );
  }

  enableDesktop(machineId: string, desktop?: DesktopPack) {
    return this.http.request(
      desktopPath(machineId),
      "POST",
      readRequest(EnableRemoteDesktopSchema, { desktop }),
      (body) => parseResponse(RemoteDesktopStatusSchema, body),
      { key: randomKey(), retry: false, timeoutMilliseconds: 250000 },
    );
  }

  disableDesktop(machineId: string, desktop: DesktopPack) {
    const query = new URLSearchParams(
      readRequest(DisableRemoteDesktopSchema, { desktop }),
    );
    return this.http.request(
      desktopPath(machineId) + "?" + query,
      "DELETE",
      undefined,
      (body) => parseResponse(ConfiguredDesktopSchema, body),
      { retry: false },
    );
  }

  leaseServices(ticketId: string) {
    return this.http.request(
      leaseServicesPath(ticketId),
      "GET",
      undefined,
      (body) => parseResponse(LeaseRemoteStatusSchema, body),
    );
  }

  changeLeaseService(
    ticketId: string,
    protocol: LeaseDesktopProtocol,
    enabled: boolean,
    desktop?: DesktopPack,
  ) {
    return this.http.request(
      leaseServicesPath(ticketId),
      "PUT",
      readRequest(LeaseRemoteChangeSchema, { protocol, enabled, desktop }),
      (body) => parseResponse(LeaseRemoteStatusSchema, body),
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

function desktopPath(machineId: string): string {
  return (
    "/v1/admin/devices/" + encodeURIComponent(machineId) + "/remote-desktop"
  );
}

function leaseServicesPath(ticketId: string): string {
  return "/v1/tickets/" + encodeURIComponent(ticketId) + "/remote-services";
}
