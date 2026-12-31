import {
  VM_RUNTIME_REQUEST_BYTES,
  VM_RUNTIME_RESPONSE_BYTES,
  VmRuntimeDeviceRequestSchema,
  VmRuntimeExchangeResultSchema,
} from "@hitchlet/contracts/internal";
import type {
  PreparedVmRuntime,
  VmDeviceTransportInput,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  HyperVRuntimeHttpClient,
  readHyperVRuntimeFacts,
} from "@hitchlet/provider-hyperv/runtime-client";
import {
  TartRuntimeHttpClient,
  readTartRuntimeFacts,
} from "@hitchlet/provider-tart/runtime-client";
import type { VmDeviceBindings } from "@hitchlet/inventory";
import {
  RuntimeAgentResponseError,
  RuntimeAgentTransportError,
  type RuntimeAgentJsonTransport,
} from "@hitchlet/runtime-client";
import { z } from "zod";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";

type Backend = "tart" | "hyperv";
type AdoptionContext = { consumerId: string; requestId: string };
const actionKind = z.object({ action: z.object({ kind: z.string() }) });
const cleanupKinds: Record<Backend, ReadonlySet<string>> = {
  tart: new Set([
    "inspect",
    "network.revoke",
    "destroy",
    "checkout.capture",
    "checkout.release",
  ]),
  hyperv: new Set([
    "inspect",
    "stop",
    "destroy",
    "checkout.capture",
    "checkout.accept",
    "checkout.release",
  ]),
};

/** Sends the existing native VM protocol over the registered device's channel. */
export class DeviceVmRuntime {
  public constructor(
    private readonly bindings: VmDeviceBindings,
    private readonly channels: DeviceChannels,
  ) {}

  public async listTransports(machineId: string) {
    const [connections, recoveryConnections] = await Promise.all([
      this.bindings.listVmDeviceConnections(machineId),
      this.bindings.vmRecoveryConnections(machineId),
    ]);
    const candidates = connections.some(({ adoptable }) => adoptable)
      ? await this.bindings.listVmAdoptionDevices(machineId)
      : [];
    return [
      ...connections.map(
        ({
          enrollmentId,
          activeEndpoint,
          backendKind,
          connectionId,
          name,
          retired,
          adoptable,
        }) => ({
          connectionId,
          backendKind,
          name,
          ...(retired ? { retired: true as const } : {}),
          transport:
            enrollmentId && activeEndpoint === "device://" + enrollmentId
              ? "device"
              : "http",
          channel: enrollmentId
            ? this.channelState(enrollmentId, backendKind)
            : "offline",
          ...(adoptable
            ? {
                adoptableDevices: candidates.map((candidate) => ({
                  ...candidate,
                  channel: this.channelState(
                    candidate.enrollmentId,
                    backendKind,
                  ),
                })),
              }
            : {}),
        }),
      ),
      ...recoveryConnections.map(
        ({
          enrollmentId,
          activeEndpoint,
          backendKind,
          connectionId,
          name,
        }) => ({
          connectionId,
          backendKind,
          name,
          transport:
            activeEndpoint === "device://" + enrollmentId
              ? "device"
              : "pending",
          channel: this.channelState(enrollmentId, backendKind),
          cleanupOnly: true,
        }),
      ),
    ];
  }

  /** Verifies a newly configured namespace over the same native facts protocol. */
  public async preparedFacts(
    enrollmentId: string,
    backend: Backend,
    runtime: PreparedVmRuntime,
  ) {
    const locator = {
      enrollmentId,
      namespaceId: runtime.nativeRuntimeNamespaceId,
    };
    const transport = this.transport(locator, backend);
    const read =
      backend === "tart" ? readTartRuntimeFacts : readHyperVRuntimeFacts;
    const facts = await read(
      transport,
      runtime.installationId,
      runtime.runtimeIdentityId,
      30_000,
    );
    if (facts.nativeRuntimeNamespaceId !== runtime.nativeRuntimeNamespaceId)
      throw new ApplicationError("conflict");
    if (backend === "tart") {
      if (
        !("hostArch" in facts) ||
        facts.hostOS !== "macos" ||
        facts.hostArch !== "arm64"
      )
        throw new ApplicationError("invalid_request");
    } else if (
      !("available" in facts) ||
      !facts.available ||
      facts.hostOS !== "windows" ||
      facts.hostArchitecture !== "AMD64" ||
      !facts.hostCpuCount ||
      !facts.hostMemoryBytes ||
      !facts.hyperVVersion
    )
      throw new ApplicationError("invalid_request");
    return facts;
  }

  channelState(enrollmentId: string, backend: Backend) {
    return this.channels.commandState(enrollmentId, [
      backend + ".facts",
      backend + ".action",
    ]);
  }

  public async switchTransport(
    connectionId: string,
    input: VmDeviceTransportInput,
    actor: AdoptionContext,
  ) {
    const { machineId, adoptEnrollmentId } = input;
    const adoption =
      adoptEnrollmentId === undefined
        ? undefined
        : await this.bindings.vmDeviceAdoptionCandidate(
            connectionId,
            machineId,
            adoptEnrollmentId,
          );
    const target =
      adoptEnrollmentId === undefined
        ? await this.bindings.vmDeviceCandidate(connectionId, machineId)
        : adoption;
    if (!target) {
      if (adoptEnrollmentId !== undefined)
        throw new ApplicationError("not_found");
      return this.bindRecoveryTransport(connectionId, machineId, actor);
    }
    const endpoint = "device://" + target.enrollmentId;
    if (adoption && target.activeEndpoint === endpoint)
      return { connectionRevisionId: target.revisionId };

    const transport = this.transport(target, target.backend);
    const read =
      target.backend === "tart" ? readTartRuntimeFacts : readHyperVRuntimeFacts;
    const facts = await read(
      transport,
      target.installationId,
      target.runtimeIdentityId,
      30_000,
    ).catch(verificationFailure);
    if (facts.nativeRuntimeNamespaceId !== target.namespaceId)
      throw new ApplicationError("conflict");
    if (
      target.activeEndpoint === endpoint &&
      !("retired" in target && target.retired)
    )
      return { connectionRevisionId: target.revisionId };
    if (adoption && "available" in facts && !facts.available)
      throw new ApplicationError("conflict");
    const witnesses = adoption
      ? await this.verifyExistingVms(connectionId, target, transport)
      : [];
    const connectionRevisionId = await this.bindings.activateVmDeviceRevision(
      connectionId,
      target.revisionId,
      target.enrollmentId,
      facts,
      adoption
        ? {
            ...actor,
            machineId,
            sourceMachineId: adoption.sourceMachineId,
            witnesses,
          }
        : undefined,
    );
    return { connectionRevisionId };
  }

  private async bindRecoveryTransport(
    connectionId: string,
    machineId: string,
    actor: AdoptionContext,
  ) {
    const target = await this.bindings.vmRecoveryCandidate(
      connectionId,
      machineId,
    );
    if (!target) throw new ApplicationError("not_found");
    if (target.activeEndpoint === "device://" + target.enrollmentId)
      return { connectionRevisionId: target.revisionId };
    const transport = this.transport(target, target.backend, true);
    const read =
      target.backend === "tart" ? readTartRuntimeFacts : readHyperVRuntimeFacts;
    const facts = await read(
      transport,
      target.installationId,
      target.runtimeIdentityId,
      30_000,
    ).catch(verificationFailure);
    if (
      facts.nativeRuntimeNamespaceId !== target.namespaceId ||
      ("available" in facts && !facts.available)
    )
      throw new ApplicationError("conflict");
    const witnesses = await this.verifyExistingVms(
      connectionId,
      target,
      transport,
      true,
    );
    const connectionRevisionId = await this.bindings.activateVmRecoveryRevision(
      {
        ...actor,
        connectionId,
        machineId,
        originalRevision: target.revisionId,
        enrollmentId: target.enrollmentId,
        facts,
        witnesses,
      },
    );
    return { connectionRevisionId };
  }

  private async verifyExistingVms(
    connectionId: string,
    target: {
      backend: Backend;
      installationId: string;
      runtimeIdentityId: string;
    },
    transport: RuntimeAgentJsonTransport,
    recovery = false,
  ) {
    const deadlineMs = Date.now() + 30_000;
    const witnesses = await this.bindings.vmBindingWitnesses(
      connectionId,
      recovery,
    );
    const verified = [];
    for (const witness of witnesses) {
      if (
        !witness.nativeId ||
        !witness.connectionRevisionId ||
        !witness.operationId
      )
        throw new ApplicationError("conflict");
      const identity = {
        installationId: target.installationId,
        runtimeIdentityId: target.runtimeIdentityId,
        allocationId: witness.allocationId,
        operationId: witness.operationId,
        connectionRevisionId: witness.connectionRevisionId,
        purpose: witness.purpose,
        generation: witness.generation,
        controlVersion: witness.controlVersion,
      };
      const options = {
        transport,
        installationId: identity.installationId,
        runtimeIdentityId: identity.runtimeIdentityId,
        controllerEpoch: witness.controllerEpoch,
        deadlineMs,
      };
      const observed =
        target.backend === "tart"
          ? await new TartRuntimeHttpClient(options)
              .inspect(identity)
              .catch(verificationFailure)
          : await new HyperVRuntimeHttpClient(options)
              .inspect(identity)
              .catch(verificationFailure);
      const nativeId =
        "vmName" in observed
          ? observed.vmName
          : "vm" in observed
            ? observed.vm?.id
            : undefined;
      const exactVm =
        observed.presence === "present" && nativeId === witness.nativeId;
      const confirmedAbsent = recovery && observed.presence === "absent";
      if (!exactVm && !confirmedAbsent) throw new ApplicationError("conflict");
      verified.push({
        allocationId: identity.allocationId,
        operationId: identity.operationId,
        connectionRevisionId: identity.connectionRevisionId,
        nativeId: witness.nativeId,
        generation: identity.generation,
        controlVersion: identity.controlVersion,
        controllerEpoch: options.controllerEpoch,
      });
    }
    return verified;
  }

  public async forRevision(
    revisionId: string,
    backend: Backend,
    cleanup = false,
    revalidateAccess?: () => Promise<void>,
  ): Promise<RuntimeAgentJsonTransport | undefined> {
    const binding = await this.bindings.vmDeviceRevision(revisionId, backend);
    if (!binding) return;
    if (!cleanup && binding.cleanupOnly)
      throw new Error("Retired VM transport is available for cleanup only");
    const revalidate = binding.cleanupOnly
      ? async () => {
          const current = await this.bindings.vmDeviceRevision(
            revisionId,
            backend,
          );
          if (current?.revisionId !== binding.revisionId)
            throw new Error("VM cleanup transport changed");
          await revalidateAccess?.();
        }
      : revalidateAccess;
    return this.transport(binding, backend, cleanup, revalidate);
  }

  private transport(
    binding: { enrollmentId: string; namespaceId: string },
    backend: Backend,
    cleanup = false,
    revalidateAccess?: () => Promise<void>,
  ): RuntimeAgentJsonTransport {
    return {
      exchangeJson: async (path, payload, timeoutMs = 30_000) => {
        const operation =
          path === `/v1/${backend}/facts`
            ? "facts"
            : path === `/v1/${backend}/actions`
              ? "action"
              : undefined;
        if (!operation) throw new Error("Invalid device VM runtime operation");
        if (
          cleanup &&
          operation === "action" &&
          !cleanupKinds[backend].has(actionKind.parse(payload).action.kind)
        )
          throw new Error("Device VM action is unavailable during cleanup");
        const request = VmRuntimeDeviceRequestSchema.parse({
          nativeRuntimeNamespaceId: binding.namespaceId,
          request: payload,
        });
        if (
          Buffer.byteLength(JSON.stringify(request)) > VM_RUNTIME_REQUEST_BYTES
        )
          throw new RuntimeAgentResponseError(413);
        await revalidateAccess?.();
        let result;
        try {
          result = await this.channels.call(
            binding.enrollmentId,
            (id) => ({ type: `${backend}.${operation}`, id }),
            typeof timeoutMs === "number"
              ? AbortSignal.timeout(timeoutMs)
              : "signal" in timeoutMs
                ? timeoutMs.signal
                : AbortSignal.timeout(
                    Math.max(0, timeoutMs.deadlineMs - Date.now()),
                  ),
            {
              request,
              maxBytes: VM_RUNTIME_RESPONSE_BYTES,
              decode: (value) => VmRuntimeExchangeResultSchema.parse(value),
              cleanup,
            },
          );
        } catch {
          throw new RuntimeAgentTransportError(true);
        }
        if (result.status !== 200)
          throw new RuntimeAgentResponseError(result.status);
        return result.body;
      },
    };
  }
}

function verificationFailure(error: unknown): never {
  throw new ApplicationError(
    error instanceof RuntimeAgentTransportError
      ? "management_result_unknown"
      : "conflict",
  );
}
