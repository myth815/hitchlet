import type { DockerRegistryRelays } from "./docker-registry-relays.js";
import type { DeviceDockerChannels } from "./device-docker-channels.js";
import type { DeviceVmRuntime } from "./device-vm-runtime.js";
import {
  inspectRecoveredHyperVGuest,
  recoverHyperVGuestAddress,
} from "../hyperv/hyperv-guest-recovery.js";
import {
  hyperVSshKeyFingerprint,
  probeHyperVInfrastructure,
} from "@hitchlet/provider-hyperv/ssh-readiness";
import type {
  DirectDockerEvidence,
  SshEngineDeploymentTarget,
} from "@hitchlet/contracts/admin";
import {
  enrollmentManagementKey,
  hostEnrollmentSecretRef,
} from "@hitchlet/inventory";
import {
  probeDirectDocker,
  SshDockerTransport,
  type DockerEngineTransport,
} from "@hitchlet/provider-docker";
import type { HyperVGuestDockerProof } from "@hitchlet/environments";
import type { ClaimedImageCacheOperation } from "@hitchlet/images";
import type { DockerCacheRuntime } from "@hitchlet/provider-docker/cache";
import { HyperVSshRelay } from "@hitchlet/provider-hyperv/ssh-relay";
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import type {
  DockerConnectionActivations,
  DockerConnectionBindings,
  DockerSshRevision,
  SecretReader,
} from "@hitchlet/runtime-client";

type DockerAgent = { readonly id: string; readonly baseUrl: string };

function localRuntime(agent: DockerAgent) {
  const url = new URL(agent.baseUrl);
  if (
    url.protocol === "https:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost")
  )
    return { id: agent.id, port: Number(url.port || 443) };
}

type PinnedGuestSocket = {
  readonly host: string;
  readonly port: number;
  readonly hostKey: string;
  readonly username?: string;
};

/** Assembles the direct Docker socket and existing enrollment credentials. */
export class DockerSshConnections {
  /**
   * Wires durable Docker connection ports, credential storage, and the existing enrollment SSH adapter.
   * @param activations - Durable verified connection activations.
   * @param bindings - Durable Docker connection revision lookup.
   * @param secrets - Encrypted management credentials.
   * @param ssh - SSH implementation used for pinned host management.
   */
  public constructor(
    private readonly activations: DockerConnectionActivations,
    private readonly bindings: DockerConnectionBindings,
    private readonly secrets: SecretReader,
    private readonly ssh: HostEnrollmentSshConnection = new HostEnrollmentSshConnection(),
    private readonly devices?: DeviceDockerChannels,
    private readonly hyperVRecovery?: {
      devices: Pick<DeviceVmRuntime, "forRevision">;
      probeGuest?: typeof probeHyperVInfrastructure;
    },
    private readonly registryRelays?: DockerRegistryRelays,
  ) {}

  /**
   * Records a verified direct connection to the exact daemon installed on the OS.
   * @param target - Published and authenticated host enrollment.
   * @param expectedEngineId - Native identity observed by the installer.
   */
  public async discover(
    target: SshEngineDeploymentTarget,
    expectedEngineId: string,
  ): Promise<void> {
    const reference: string = hostEnrollmentSecretRef(target.enrollmentId);
    const transport: DockerEngineTransport = this.transport({
      attachment: target.attachment,
      secretVersionRef: reference,
    });
    const evidence: DirectDockerEvidence = await probeDirectDocker(
      transport,
      expectedEngineId,
    );
    await this.activations.connectDockerOverSsh(target, reference, evidence);
  }

  /**
   * Observes the native daemon over the SSH identity which verified its VM delivery.
   * @param allocationId - Live platform Ubuntu allocation, never a supplied endpoint.
   * @returns Proof for the attachment transaction when the delivery contains SSH facts.
   */
  public async discoverHyperVGuest(
    allocationId: string,
  ): Promise<HyperVGuestDockerProof | undefined> {
    const guest = await this.bindings.hyperVGuestDockerTarget(allocationId);
    if (!guest) return undefined;
    const transport = this.transport({
      guest,
      secretVersionRef: guest.ssh.privateKeySecretRef,
    });
    const evidence = await probeDirectDocker(transport, guest.engineId);
    return {
      generation: guest.identity.generation,
      operationId: guest.identity.operationId,
      vmId: guest.vmId,
      guestHost: guest.guestHost,
      secretVersionRef: guest.ssh.privateKeySecretRef,
      evidence,
    };
  }

  /**
   * Reconstitutes the authenticated socket transport for an authorized revision.
   * @param revisionId - Connection revision associated with the operation.
   * @returns Native Docker transport.
   */
  public async forDeviceRevision(revisionId: string, cleanup = false) {
    return (await this.deviceRuntime(revisionId, cleanup))?.transport;
  }

  /** Storage probes and observations use the same verified revision as provision. */
  public async runtimeStreamForRevision(
    revisionId: string,
    agent: DockerAgent,
  ) {
    const local = localRuntime(agent);
    if (!local) return;
    const device = await this.bindings.dockerDeviceRevision(revisionId);
    if (device && this.devices)
      return this.devices.networkStream(
        device.enrollmentId,
        device.engineId,
        local,
        false,
      );
    // Only an authenticated SSH revision can legitimately use a local forward.
    if (device || !(await this.bindings.dockerSshRevision(revisionId)))
      throw new Error("Docker Runtime connection is unavailable");
  }

  private async deviceRuntime(
    revisionId: string,
    cleanup: boolean,
    agent?: DockerAgent,
  ) {
    if (!this.devices) return undefined;
    const device = await this.bindings.dockerDeviceRevision(revisionId);
    if (!device) return undefined;
    const imageRelay = this.registryRelays?.forDevice(
      device.enrollmentId,
      device.engineId,
    );
    // Device deployments can keep Runtime on node loopback. Direct
    // management addresses and SSH revisions keep their original path.
    const local = agent && localRuntime(agent);
    const networkStream =
      local &&
      this.devices.networkStream(
        device.enrollmentId,
        device.engineId,
        local,
        cleanup,
      );
    return {
      ...(networkStream && { networkStream }),
      transport: this.devices.transport(
        device.enrollmentId,
        device.engineId,
        cleanup,
      ),
      ...(imageRelay ? { imageRelay } : {}),
    };
  }

  public async forRevision(
    revisionId: string,
    cleanup = false,
    guestEpoch?: number,
  ): Promise<DockerEngineTransport> {
    return (await this.forRuntimeRevision(revisionId, cleanup, guestEpoch))
      .transport;
  }

  public async forRuntimeRevision(
    revisionId: string,
    cleanup = false,
    guestEpoch?: number,
    agent?: DockerAgent,
  ) {
    const device = await this.deviceRuntime(revisionId, cleanup, agent);
    if (device) return device;
    const binding = await this.bindings.dockerSshRevision(revisionId, cleanup);
    if (!binding) throw new Error("Frozen Docker connection is unavailable");
    const transport =
      guestEpoch !== undefined && "guest" in binding
        ? (
            await this.currentGuest(
              binding,
              guestEpoch,
              Date.now() + 15000,
              cleanup,
            )
          ).transport
        : this.transport(binding);
    return { transport };
  }

  /** Proves absence of the original guest VM without dialing an obsolete address. */
  public async missingGuest(
    revisionId: string,
    controllerEpoch: number,
    deadlineMs: number,
    removeOrphanedDisks = false,
  ) {
    const binding = await this.bindings.dockerSshRevision(revisionId, true);
    if (!binding || !("guest" in binding) || !this.hyperVRecovery) return;
    const { guest } = binding;
    const result = await inspectRecoveredHyperVGuest(
      this.hyperVRecovery.devices,
      guest,
      controllerEpoch,
      deadlineMs,
      removeOrphanedDisks ? "remove_orphaned_disks" : "inspect",
    );
    if (result.presence === "absent" && result.absentVmId === guest.vmId)
      return guest;
  }

  /** Rebinds the socket for a claimed cleanup using only the guest's current native address. */
  public async forRecoveredGuest(
    revisionId: string,
    controllerEpoch: number,
    deadlineMs: number,
  ) {
    const binding = await this.bindings.dockerSshRevision(revisionId, true);
    if (!binding || !("guest" in binding) || !this.hyperVRecovery)
      throw new Error("The retired Hyper-V guest binding is unavailable");
    return this.currentGuest(binding, controllerEpoch, deadlineMs, true);
  }

  private async currentGuest(
    binding: Extract<DockerSshRevision, { guest: unknown }>,
    controllerEpoch: number,
    deadlineMs: number,
    cleanup: boolean,
  ) {
    if (!this.hyperVRecovery)
      throw new Error("The guest Runtime is unavailable");
    const verify = this.hyperVRecovery.probeGuest ?? probeHyperVInfrastructure;
    const guestHost = await recoverHyperVGuestAddress(
      this.hyperVRecovery.devices,
      binding.guest,
      controllerEpoch,
      deadlineMs,
      async (host, expires) =>
        this.withTarget(
          { ...binding, guest: { ...binding.guest, guestHost: host } },
          (endpoint, privateKey) =>
            verify({
              ...endpoint,
              username: binding.guest.ssh.username,
              hostPublicKey: endpoint.hostKey,
              privateKey,
              hostKeyFingerprint: hyperVSshKeyFingerprint(endpoint.hostKey),
              clientPublicKeyFingerprint: hyperVSshKeyFingerprint(
                privateKey,
                true,
              ),
              deadlineMs: expires,
            }),
          AbortSignal.timeout(Math.max(1, expires - Date.now())),
          expires,
        ),
      cleanup,
    );
    return {
      guestHost,
      previousGuestHost: binding.guest.guestHost,
      transport: this.transport({
        ...binding,
        guest: { ...binding.guest, guestHost },
      }),
    };
  }

  public async deviceStorage(
    revisionId: string,
    controllerEpoch: number,
    request: import("@hitchlet/contracts/internal").RuntimeStorageRequest,
  ) {
    if (!this.devices || request.inventory || request.mounts.length)
      return undefined;
    const binding = await this.bindings.dockerDeviceRevision(revisionId);
    if (!binding) return undefined;
    if (binding.engineId !== request.nativeEngineId)
      throw new Error("Docker capacity request targets a different Engine");
    const facts = await this.devices.disk(
      binding.enrollmentId,
      binding.engineId,
    );
    return {
      requestId: request.requestId,
      installationId: request.installationId,
      runtimeIdentityId: request.runtimeIdentityId,
      nativeEngineId: request.nativeEngineId,
      controllerEpoch,
      observedAtMs: facts.observedAtMs,
      receivedAtMs: Date.now(),
      inventory: null,
      mounts: [],
      imageStore: { root: facts.root, availableMiB: facts.availableMiB },
    };
  }

  /**
   * Opens the current native transport for the original image-cache target.
   * @param operation - Claimed operation with its frozen Engine and endpoint.
   * @returns Transport and identity for the provider's own live Engine check.
   */
  public async forImageCacheOperation(
    operation: ClaimedImageCacheOperation,
  ): Promise<DockerCacheRuntime> {
    const revisionId = await this.bindings.dockerImageCacheRevision(operation);
    if (!revisionId)
      throw new Error("Docker cache target has no current revision");
    return {
      ...(await this.forRuntimeRevision(revisionId)),
      environmentId: operation.providerEndpointId,
      engineId: operation.nativeEngineId,
    };
  }

  /**
   * Reads fresh evidence over a previously verified direct connection.
   * @param revisionId - Connection to verify.
   * @returns Engine identity, versions and inventory.
   */
  public async probe(revisionId: string): Promise<DirectDockerEvidence> {
    const device =
      this.devices && (await this.bindings.dockerDeviceRevision(revisionId));
    return device
      ? probeDirectDocker(
          this.devices!.transport(device.enrollmentId, device.engineId),
          device.engineId,
          "device",
        )
      : probeDirectDocker(await this.forRevision(revisionId));
  }

  /**
   * Checks that an old key is rejected by the exact pinned SSH host.
   * @param revisionId - Historical connection revision to prove revoked.
   */
  public async assertCredentialRevoked(revisionId: string): Promise<void> {
    const binding = await this.bindings.dockerSshRevision(revisionId);
    if (!binding)
      throw new Error("Historical Docker SSH binding is unavailable");
    if (
      await this.withTarget(binding, (endpoint, key) =>
        this.ssh.acceptsManagementKey(endpoint, key),
      )
    ) {
      throw new Error("Old Docker SSH credential is not proven revoked");
    }
  }

  /**
   * Stages verified replacement credentials for offline Controller takeover.
   * @param revisionId - Active revision of the original pinned SSH binding.
   * @param secretRef - Encrypted replacement key already installed on that host.
   * @returns Reference to the activated revision for the takeover plan.
   */
  public async stageRecoveryCredential(revisionId: string, secretRef: string) {
    const binding = await this.bindings.dockerSshRevision(revisionId);
    const current = await this.bindings.recoveryRevision(revisionId);
    if (!binding || !current || binding.secretVersionRef === secretRef)
      throw new Error(
        "Recovery requires a replacement key for the original Docker SSH binding",
      );
    const evidence = await probeDirectDocker(
      this.transport({ ...binding, secretVersionRef: secretRef }),
      current.nativeEngineId,
    );
    return this.activations.activateDockerSshRevision(
      revisionId,
      secretRef,
      evidence,
    );
  }

  /**
   * Creates a socket channel that speaks the Docker CLI's binary relay protocol.
   * @param binding - Pinned host or guest and its encrypted credential.
   * @returns Native Docker HTTP transport.
   */
  private transport(binding: DockerSshRevision): DockerEngineTransport {
    return new SshDockerTransport(
      async (use, signal: AbortSignal): Promise<void> => {
        await this.withTarget(
          binding,
          (endpoint, key) =>
            this.ssh.managedLinuxStream(
              endpoint,
              key,
              "sudo -n docker -H unix:///var/run/docker.sock system dial-stdio",
              use,
              signal,
            ),
          signal,
        );
      },
    );
  }

  /**
   * Opens the existing Host Enrollment path or the authenticated Hyper-V guest path.
   * @param binding - Durable origin and current SSH credential for one Engine.
   * @param use - Runs one native exchange before any loopback relay is discarded.
   * @param signal - Optional deadline for opening and consuming the transport.
   * @returns The result of the exchange over its verified connection.
   */
  private async withTarget<T>(
    binding: DockerSshRevision,
    use: (endpoint: PinnedGuestSocket, key: string) => Promise<T>,
    signal?: AbortSignal,
    deadlineMs = Date.now() + 10_000,
  ): Promise<T> {
    signal?.throwIfAborted();
    const secret = await this.secrets.get(binding.secretVersionRef);
    if ("attachment" in binding)
      return use(binding.attachment, enrollmentManagementKey(secret));
    const guest = binding.guest;
    const relay = guest.relay ? new HyperVSshRelay(this.secrets) : null;
    try {
      const destination =
        relay && guest.relay
          ? await relay.ensure({
              identity: guest.identity,
              vmId: guest.vmId,
              guestHost: guest.guestHost,
              profile: guest.relay,
              deadlineMs,
            })
          : { host: guest.guestHost, port: 22 };
      signal?.throwIfAborted();
      return await use(
        {
          ...destination,
          hostKey: guest.ssh.hostPublicKey,
          username: guest.ssh.username,
        },
        secret,
      );
    } finally {
      await relay?.closeAll();
    }
  }
}
