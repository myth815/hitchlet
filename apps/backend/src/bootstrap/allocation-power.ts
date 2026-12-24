import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  TartNodeRuntimeConfigSchema,
  HyperVNodeRuntimeConfigSchema,
  type DevicePowerAction,
  type InstancePowerAction,
  type DevicePowerReceipt,
  type DevicePowerView,
} from "@hitchlet/contracts/admin";
import {
  type InstancePowerState as Observed,
  type EnvironmentPower,
} from "@hitchlet/environments";
import { DockerAllocationRuntime } from "@hitchlet/provider-docker";
import {
  InstancePower,
  type AllocationPowerTarget,
  type InstanceHostPower,
  type InstancePowerDriver,
  type InstancePowerStore,
} from "@hitchlet/power-control";
import type { DockerSshConnections } from "./providers/runtime/docker-connections.js";
import type { DeviceVmRuntime } from "./providers/runtime/device-vm-runtime.js";
import {
  createTartRuntimeClient,
  createHyperVRuntimeClient,
} from "./providers/runtime/runtime-credentials.js";
import type { LocalSecretStore } from "./local-secret-store.js";

export async function dockerAllocationRuntime(
  docker: Pick<DockerSshConnections, "forRevision">,
  target: AllocationPowerTarget,
) {
  return new DockerAllocationRuntime(
    await docker.forRevision(
      target.revisionId,
      false,
      target.parent ? target.controllerEpoch : undefined,
    ),
    target,
  );
}

function confirmed(value: string | undefined): Observed {
  if (value === "running" || value === "stopped") return value;
  throw new ApplicationError("management_result_unknown");
}

/** Native Docker, Tart and Hyper-V adapter for verified instance power. */
class NativeInstancePowerDriver implements InstancePowerDriver {
  constructor(
    private readonly docker:
      | Pick<DockerSshConnections, "forRevision">
      | undefined,
    private readonly devices: Pick<DeviceVmRuntime, "forRevision">,
    private readonly secrets: LocalSecretStore | undefined,
  ) {}

  async observe(
    target: AllocationPowerTarget,
    verify: () => Promise<void>,
  ): Promise<Observed> {
    return this.native(target, undefined, verify);
  }

  async execute(
    target: AllocationPowerTarget,
    action: InstancePowerAction,
    verify: () => Promise<void>,
  ): Promise<Observed> {
    return this.native(target, action, verify);
  }

  private async native(
    t: AllocationPowerTarget,
    action: InstancePowerAction | undefined,
    verify: () => Promise<void>,
  ): Promise<Observed> {
    if (t.provider === "docker" && this.docker) {
      const engine = await dockerAllocationRuntime(this.docker, t);
      return action ? engine.power(action, verify) : engine.state();
    }
    const secrets = this.secrets;
    if (!secrets || !["tart", "hyperv"].includes(t.provider))
      throw new ApplicationError("execution_mode_unsupported");
    const { identity, controllerEpoch } = t;
    const common = {
      installationId: identity.installationId,
      runtimeIdentityId: identity.runtimeIdentityId,
      controllerEpoch,
      secrets,
      deadlineMs: Date.now() + 60000,
    };
    const profile = JSON.parse(t.config).runtimeProfile;
    const target = t.nativeIds[0]!;
    if (t.provider === "tart") {
      if (action === "shutdown" || action === "restart")
        throw new ApplicationError("execution_mode_unsupported");
      const client = createTartRuntimeClient(
        { ...common, profile: TartNodeRuntimeConfigSchema.parse(profile) },
        await this.devices.forRevision(t.revisionId, "tart", false, verify),
      );
      await verify();
      const result = action
        ? await client.power(identity, target, action)
        : await client.inspect(identity);
      if (result.presence !== "present" || result.vmName !== target)
        throw new ApplicationError("conflict");
      return confirmed(result.state);
    }
    const client = await createHyperVRuntimeClient(
      {
        ...common,
        profile: HyperVNodeRuntimeConfigSchema.parse(profile),
        revalidateAccess: verify,
      },
      await this.devices.forRevision(t.revisionId, "hyperv", false, verify),
    );
    await verify();
    const result = action
      ? await client.power(identity, target, action)
      : await client.inspect(identity, target);
    if (result.presence !== "present" || result.vm?.id !== target)
      throw new ApplicationError("conflict");
    return confirmed(result.vm.state);
  }
}

/** Wires instance power coordination to the native provider adapter. */
export class AllocationPower implements EnvironmentPower {
  private readonly power: InstancePower;
  constructor(
    store: InstancePowerStore,
    host: InstanceHostPower,
    docker: Pick<DockerSshConnections, "forRevision"> | undefined,
    devices: Pick<DeviceVmRuntime, "forRevision">,
    secrets: LocalSecretStore | undefined,
  ) {
    this.power = new InstancePower(
      store,
      host,
      new NativeInstancePowerDriver(docker, devices, secrets),
    );
  }
  async view(id: string): Promise<DevicePowerView> {
    return this.power.view(id);
  }
  async request(
    id: string,
    action: DevicePowerAction,
  ): Promise<DevicePowerReceipt> {
    return this.power.request(id, action);
  }
  async recover(): Promise<void> {
    return this.power.recover();
  }
}
