import type {
  DirectDockerEvidence,
  EngineDeploymentTarget,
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
import type { Storage } from "@hitchlet/sqlite";
import {
  SQLiteProviderConnectionStore,
  SQLiteRuntimeBindings,
  type DockerSshRevision,
} from "@hitchlet/sqlite/execution";

type PinnedGuestSocket = {
  readonly host: string;
  readonly port: number;
  readonly hostKey: string;
  readonly username?: string;
};

/** Assembles the direct Docker socket and existing enrollment credentials. */
export class DockerSshConnections {
  private readonly bindings: SQLiteRuntimeBindings;
  private readonly connections: SQLiteProviderConnectionStore;

  /**
   * Wires persistence, credential storage, and the existing enrollment SSH adapter.
   * @param storage - Active Controller ledger.
   * @param secrets - Encrypted management credentials.
   * @param ssh - SSH implementation used for pinned host management.
   */
  public constructor(
    storage: Storage,
    private readonly secrets: { get(ref: string): Promise<string> },
    private readonly ssh: HostEnrollmentSshConnection = new HostEnrollmentSshConnection(),
  ) {
    this.bindings = new SQLiteRuntimeBindings(storage);
    this.connections = new SQLiteProviderConnectionStore(storage);
  }

  /**
   * Records a verified direct connection to the exact daemon installed on the OS.
   * @param target - Published and authenticated host enrollment.
   * @param expectedEngineId - Native identity observed by the installer.
   */
  public async discover(
    target: EngineDeploymentTarget,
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
    await this.connections.connectDockerOverSsh(target, reference, evidence);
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
  public async forRevision(revisionId: string): Promise<DockerEngineTransport> {
    const binding = await this.bindings.dockerSshRevision(revisionId);
    if (!binding)
      throw new Error("Frozen Docker SSH connection is unavailable");
    return this.transport(binding);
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
      throw new Error("Docker cache target has no current SSH revision");
    return {
      transport: await this.forRevision(revisionId),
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
    return probeDirectDocker(await this.forRevision(revisionId));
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
    return this.connections.activateDockerSshRevision(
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
              deadlineMs: Date.now() + 10_000,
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
