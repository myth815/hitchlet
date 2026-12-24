import type { Duplex } from "node:stream";
import { z } from "zod";
import type { LeaseDesktopProtocol } from "@hitchlet/contracts";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import { notFound } from "@hitchlet/contracts/application-errors";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { SecretStore } from "@hitchlet/identity/secrets";
import {
  LeaseRemoteServices,
  type LeaseRemoteRuntime,
  type LeaseRemoteSecretStore,
  type LeaseRemoteStore,
  type LeaseRemoteWorkload,
} from "@hitchlet/lease-remote";
import {
  DockerAllocationRuntime,
  type DockerEngineTransport,
} from "@hitchlet/provider-docker";
import type { DockerToolPackTarget } from "../providers/runtime/runtime-tool-packs.js";
import { verifyConsumerTunnelBanner } from "./consumer-tunnel.js";
import {
  DockerDesktop,
  DockerDesktopWorkload,
  type DockerDesktopTools,
} from "./docker-desktop.js";

/** Current allocation facts needed to resolve one verified Docker workload. */
export interface LeaseRemoteAllocationTarget {
  /** Native execution provider. */
  readonly provider: string;
  /** Original allocation and operation identity. */
  readonly identity: VmAllocationIdentity;
  /** Frozen Node configuration containing the Runtime profile. */
  readonly config: string;
  /** Current verified connection revision. */
  readonly revisionId: string;
  /** Original Docker engine identity. */
  readonly engineId: string;
  /** Frozen provision contract hash. */
  readonly contractHash: string;
  /** Expected native containers owned by the allocation. */
  readonly nativeIds: readonly string[];
  /** Node that owns the allocation. */
  readonly nodeId: string;
}

/** Narrow allocation lookup used to resolve original Docker workloads. */
export interface LeaseRemoteAllocations {
  /**
   * Reads current facts for one original allocation.
   * @param allocationId - Original allocation identity.
   * @returns Current allocation facts.
   */
  target(allocationId: string): Promise<LeaseRemoteAllocationTarget>;
}

/** Narrow Docker connection lookup used to resolve original workloads. */
export interface LeaseRemoteDockerConnections {
  /**
   * Resolves the verified device-backed Docker transport for a connection revision.
   * @param revisionId - Frozen connection revision.
   * @param cleanup - Allows a retired device connection for cleanup only.
   * @returns Connected Docker transport, when this revision is device-backed.
   */
  forDeviceRevision(
    revisionId: string,
    cleanup?: boolean,
  ): Promise<DockerEngineTransport | undefined>;
}

/** Narrow VNC tool operations injected into the Docker workload adapter. */
export type LeaseRemoteVncTools = DockerDesktopTools;

/** Explicit ports for the concrete Docker lease remote runtime adapter. */
export interface DockerLeaseRemoteRuntimePorts {
  /** Original allocation facts. */
  readonly allocations: LeaseRemoteAllocations;
  /** Verified Docker transport lookup. */
  readonly docker: LeaseRemoteDockerConnections;
  /** Encrypted Runtime credentials used by the consumer tunnel. */
  readonly secrets: Pick<SecretStore, "get">;
  /** VNC tool catalog, mount and detach operations. */
  readonly tools: LeaseRemoteVncTools;
}

/** Concrete Docker runtime and workload adapter for managed lease remote services. */
export class DockerLeaseRemoteRuntime implements LeaseRemoteRuntime {
  constructor(private readonly ports: DockerLeaseRemoteRuntimePorts) {}

  /**
   * Resolves the original allocation into verified native workload operations.
   * @param allocationId - Original allocation identity.
   * @param generation - Lease and allocation generation.
   * @param cleanup - Allows a retired connection for cleanup only.
   * @returns Verified workload operations bound to the original allocation.
   */
  async workload(
    allocationId: string,
    generation: number,
    cleanup: boolean,
  ): Promise<LeaseRemoteWorkload> {
    const target: LeaseRemoteAllocationTarget =
      await this.ports.allocations.target(allocationId);
    if (
      target.provider !== "docker" ||
      target.identity.purpose !== "tenant" ||
      target.identity.generation !== generation
    )
      throw notFound();
    const config: { runtimeProfile: z.infer<typeof NodeRuntimeConfigSchema> } =
      z
        .object({ runtimeProfile: NodeRuntimeConfigSchema })
        .parse(JSON.parse(target.config));
    const channel: DockerEngineTransport | undefined =
      await this.ports.docker.forDeviceRevision(target.revisionId, cleanup);
    if (!channel) throw notFound();
    const runtime: DockerAllocationRuntime = new DockerAllocationRuntime(
      channel,
      target,
    );
    const containerId: string = await runtime.workload();
    const desktop: DockerDesktop = new DockerDesktop(runtime, containerId);
    const toolTarget: DockerToolPackTarget = {
      allocationId: target.identity.allocationId,
      generation: target.identity.generation,
      containerId,
      connectionRevisionId: target.identity.connectionRevisionId,
      runtimeIdentityId: target.identity.runtimeIdentityId,
      nodeId: target.nodeId,
    };
    return new DockerDesktopWorkload({
      desktop,
      tools: this.ports.tools,
      toolTarget,
      profile: config.runtimeProfile,
      secrets: this.ports.secrets,
      installationId: target.identity.installationId,
      runtimeIdentityId: target.identity.runtimeIdentityId,
      engineId: target.engineId,
      allocationId: target.identity.allocationId,
      operationId: target.identity.operationId,
      generation: target.identity.generation,
      containerId,
      contractHash: target.contractHash,
    });
  }

  /**
   * Verifies the protocol banner on an established consumer stream.
   * @param socket - Connected tenant stream.
   * @param protocol - Service protocol expected on the stream.
   * @param signal - Cancellation of the native probe.
   */
  async verifyBanner(
    socket: Duplex,
    protocol: LeaseDesktopProtocol,
    signal: AbortSignal,
  ): Promise<void> {
    await verifyConsumerTunnelBanner(socket, protocol, signal);
  }
}

/**
 * Creates the concrete Docker workload runtime adapter.
 * @param ports - Allocations, Docker connections, secrets and VNC tools.
 * @returns Runtime adapter for managed lease remote services.
 */
export function createDockerLeaseRemoteRuntime(
  ports: DockerLeaseRemoteRuntimePorts,
): LeaseRemoteRuntime {
  return new DockerLeaseRemoteRuntime(ports);
}

/** Explicit application ports needed to compose managed lease remote services. */
export interface LeaseRemoteServicesComposition {
  /** Original binding and cleanup scan store. */
  readonly store: LeaseRemoteStore;
  /** Owner-scoped Lease and authorization facts. */
  readonly access: LeaseAccessReadPort;
  /** Original allocation lookup. */
  readonly allocations: LeaseRemoteAllocations;
  /** Verified Docker connection lookup. */
  readonly docker: LeaseRemoteDockerConnections;
  /** Protected original credentials and Runtime tunnel secrets. */
  readonly secrets: LeaseRemoteSecretStore & Pick<SecretStore, "get">;
  /** VNC catalog, mount and detach operations. */
  readonly tools: LeaseRemoteVncTools;
  /** Controller clock in Unix milliseconds. */
  readonly now?: () => number;
}

/**
 * Composes managed lease remote services with the concrete Docker runtime adapter.
 * @param input - Storage, Lease, allocation, Docker, secret and tool ports.
 * @returns Domain service wired for the Controller runtime adapter.
 */
export function createLeaseRemoteServices(
  input: LeaseRemoteServicesComposition,
): LeaseRemoteServices {
  const runtime: LeaseRemoteRuntime = createDockerLeaseRemoteRuntime({
    allocations: input.allocations,
    docker: input.docker,
    secrets: input.secrets,
    tools: input.tools,
  });
  return new LeaseRemoteServices({
    store: input.store,
    access: input.access,
    runtime,
    secrets: input.secrets,
    ...(input.now ? { now: input.now } : {}),
  });
}
