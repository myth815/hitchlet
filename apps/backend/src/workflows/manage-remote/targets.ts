import type { DeviceTargetAccess } from "@hitchlet/device-remote";
import type { OpenRemoteSession, RemoteTarget } from "@hitchlet/contracts";
import type { Principal } from "@hitchlet/identity";
import type { LeaseTargets, RemoteEndpoint } from "@hitchlet/lease-remote";

/** Keeps the administrative device list first and resolves only the selected target kind. */
export class RemoteTargets {
  constructor(
    private readonly devices: DeviceTargetAccess,
    private readonly leases: Pick<LeaseTargets, "list" | "resolve">,
  ) {}

  async list(actor: Principal): Promise<RemoteTarget[]> {
    const devices = await this.devices.list(actor);
    return [...devices, ...(await this.leases.list(actor))];
  }

  async resolve(
    actor: Principal,
    input: OpenRemoteSession,
  ): Promise<RemoteEndpoint | undefined> {
    return input.kind === "device"
      ? this.devices.resolve(actor, input)
      : this.leases.resolve(actor, input);
  }

  async desktopSetupProtocol(actor: Principal, id: string) {
    return this.devices.desktopSetupProtocol(actor, id);
  }
}
