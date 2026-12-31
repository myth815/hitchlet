import { once } from "node:events";
import { z } from "zod";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import { finished } from "node:stream/promises";
import type { SQLiteManagedNetworks } from "@hitchlet/sqlite/managed-networks";
import type { DeviceChannels } from "../../entrypoints/device-channel/channels.js";
import type { NetBirdNetworkGateway } from "./netbird.js";

type Store = Pick<SQLiteManagedNetworks, "deviceServiceTargets">;
type Target = Awaited<ReturnType<Store["deviceServiceTargets"]>>[number];
type Binding = {
  workloadId: string;
  peerId: string;
  ready: Promise<void>;
  cancel: AbortController;
};
// Initial enrollment precedes the first identity readback. Replacement
// commits a new peer ID without changing the allocation or generation.
function owns(row: Target, workloadId: string, peerId: string) {
  const b = row.endpoint;
  return (
    (b.workloadId === undefined || b.workloadId === workloadId) &&
    (b.peerContainerId === undefined || b.peerContainerId === peerId)
  );
}

const commandType = "docker.project.open";
const listening = z.object({ ready: z.literal(true) }).strict();

// TLS (including SNI, h2 and the relay WebSocket) terminates at NetBird.
// The caller cannot provide a destination or a proxy request.
async function forward(target: URL, stream: Duplex, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = createConnection({
    host: target.hostname,
    port: Number(target.port || 443),
  });
  try {
    await once(socket, "connect", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    signal.throwIfAborted();
    stream.pipe(socket).pipe(stream);
    await finished(socket, { cleanup: true, signal });
  } finally {
    socket.destroy();
  }
}

/** A session-local binding for each authorized isolated peer. No account
 * token, enrollment secret or native target is sent in the device command. */
export class DeviceProjectServices {
  private readonly active = new Map<string, Binding>();
  private closed = false;
  constructor(
    private readonly store: Store,
    private readonly gateway: NetBirdNetworkGateway,
    private readonly channels: DeviceChannels,
  ) {}

  async bind(ticketId: string, workloadId: string, peerId: string) {
    const prior = this.active.get(ticketId);
    const [row] = await this.store.deviceServiceTargets(ticketId);
    if (!row || !owns(row, workloadId, peerId))
      throw Error("managed_device_service_changed");
    return this.open(row, workloadId, peerId, prior);
  }

  release(ticketId: string) {
    const listener = this.active.get(ticketId);
    this.active.delete(ticketId);
    listener?.cancel.abort();
  }

  close() {
    this.closed = true;
    for (const id of this.active.keys()) this.release(id);
  }

  async reconcile() {
    const before = new Map(this.active);
    const rows = await this.store.deviceServiceTargets();
    for (const row of rows) {
      const prior = before.get(row.ticketId);
      before.delete(row.ticketId);
      if (this.active.get(row.ticketId) !== prior) continue;
      if (prior && !owns(row, prior.workloadId, prior.peerId))
        this.release(row.ticketId);
      const { workloadId, peerContainerId } = row.endpoint;
      if (
        workloadId &&
        peerContainerId &&
        !this.active.has(row.ticketId) &&
        this.channels.commandState(row.enrollmentId, [commandType]) === "ready"
      ) {
        // An offline node must not delay cleanup of other leases.
        void this.open(row, workloadId, peerContainerId).catch(() => undefined);
      }
    }
    for (const [id, binding] of before) {
      if (this.active.get(id) === binding) this.release(id);
    }
  }

  private async open(
    row: Target,
    workloadId: string,
    peerId: string,
    prior?: Binding,
  ) {
    const { ticketId, enrollmentId, endpoint } = row;
    const access = await this.gateway.authorize(row.consumerId);
    const target = new URL(this.gateway.endpoints.managementOrigin);
    const session = this.channels.currentSession(enrollmentId);
    if (
      this.closed ||
      !session ||
      !endpoint.isolated ||
      !endpoint.image ||
      endpoint.guest ||
      !access ||
      access.gatewayId !== row.gatewayId ||
      access.groupId !== row.groupId ||
      !this.gateway.canRoute(access, endpoint.nodeId) ||
      row.origin !== this.gateway.endpoints.managementOrigin ||
      !this.gateway.endpoints.acceptsDeviceRelay(
        endpoint.nodeId,
        endpoint.origin,
        endpoint.image,
      )
    )
      throw Error("managed_device_service_unavailable");

    const previous = this.active.get(ticketId);
    if (
      previous?.peerId === peerId &&
      previous.workloadId === workloadId &&
      !previous.cancel.signal.aborted
    )
      return previous.ready;
    if (previous && previous !== prior)
      throw Error("managed_device_service_changed");
    this.release(ticketId);
    let resolve!: () => void, reject!: (error: unknown) => void;
    const ready = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const cancel = new AbortController();
    const signal = AbortSignal.any([session, cancel.signal]);
    const setup = setTimeout(() => cancel.abort(), 15000);
    this.active.set(ticketId, { workloadId, peerId, cancel, ready });
    const clear = () => {
      clearTimeout(setup);
      if (this.active.get(ticketId)?.cancel === cancel)
        this.active.delete(ticketId);
    };
    signal.addEventListener("abort", clear, { once: true });
    void this.channels
      .withService(
        enrollmentId,
        signal,
        async (stream, stop) => {
          await ready;
          await forward(target, stream, stop);
        },
        (serviceId) =>
          this.channels.openStream(
            enrollmentId,
            (id) => ({
              type: commandType,
              id,
              serviceId,
              engineId: row.engineId,
              installationId: row.installationId,
              runtimeId: row.runtimeId,
              allocationId: endpoint.allocationId,
              generation: endpoint.generation,
              workloadId,
              peerId,
              image: endpoint.image,
              port: Number(target.port || 443),
            }),
            signal,
            async (stream) => {
              let response = "";
              for await (const data of stream) {
                response += Buffer.from(data).toString("utf8");
                if (response.length > 128)
                  throw Error("managed_device_service_invalid");
                if (!response.endsWith("\n")) continue;
                listening.parse(JSON.parse(response));
                // Never let a slow command reply reactivate a released ticket.
                const [live] = await this.store.deviceServiceTargets(ticketId);
                if (
                  !live ||
                  !owns(live, workloadId, peerId) ||
                  live.enrollmentId !== enrollmentId ||
                  live.engineId !== row.engineId ||
                  live.endpoint.allocationId !== endpoint.allocationId ||
                  live.endpoint.generation !== endpoint.generation
                )
                  throw Error("managed_device_service_changed");
                signal.throwIfAborted();
                clearTimeout(setup);
                resolve();
                // The device owns the readable half. Read until it closes
                // even when the Controller's writable half remains open.
              }
            },
          ),
      )
      .catch(reject)
      .finally(() => {
        clear();
        reject(Error("managed_device_service_closed"));
      });
    return ready;
  }
}
