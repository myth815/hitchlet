import { randomUUID, createHash } from "node:crypto";
import {
  hasFixedSshEndpoint,
  runtimeStorageMountSchema,
  supportsContainerEntrypoint,
  networkDestinationSchema,
  type TartRuntimeFacts,
  type HyperVRuntimeFacts,
} from "@hitchlet/contracts/internal";
import { validAttestedCapability } from "@hitchlet/inventory";
import { isNodeObservationFresh } from "@hitchlet/capacity";
import { z } from "zod";
import type {
  ImageValidationStore,
  ImageValidationContext,
  ValidationStorageBinding,
  ScheduleImageValidation,
  ImageValidationExecutionSelection,
  ImageValidationReceipt,
  RetryImageValidation,
  TartRuntimeFactsRequest,
  HyperVRuntimeFactsRequest,
  ValidationProofMatchers,
  ImageMinimumResources,
  ImageValidationReservation,
  AcceptedValidationStorageBinding,
  ValidationStorageGrant,
  ValidationEgressDestination,
  ValidationStorageProfile,
} from "./qualification/types.js";
import { executionEnabled } from "@hitchlet/execution-engine";


const JsonObject: z.ZodRecord<z.ZodString, z.ZodUnknown> = z.record(z.string(), z.unknown());
/** Hashes the canonical value representation used by selection receipts.
 * @param value - Serialized selection value.
 * @returns SHA-256 digest in hexadecimal form.
 */
function hash(value: string): string
{ return createHash("sha256").update(value).digest("hex"); }

/** Requires a decoded semantic object at a business boundary.
 * @param value - Value supplied by the persistence adapter or provider.
 * @param label - Human-readable field label for validation errors.
 * @returns The validated object value.
 */
function object(value: unknown, label: string): Record<string, unknown>
{
  const result: z.ZodSafeParseResult<Record<string, unknown>> = JsonObject.safeParse(value);
  if (!result.success)
  {
    throw new TypeError(`${label} is invalid`);
  }
  return result.data;
}

/** Keeps only string entries from an untrusted decoded collection.
 * @param value - Decoded collection to inspect.
 * @returns String entries, or an empty array for other values.
 */
function stringArray(value: unknown): string[]
{
  return Array.isArray(value) && value.every((item: unknown): boolean => typeof item === "string")
    ? value
    : [];
}

/** Identifies an egress rule that targets the controller host.
 * @param rule - Decoded network destination rule.
 * @returns Whether the rule is scoped to the host.
 */
function isHostScopedEgress(rule: ValidationEgressDestination): boolean
{
  return rule.destinationScope === "host";
}

/** Applies image qualification rules and delegates atomic writes to its port.
 * @remarks The adapter owns persistence encoding and transaction semantics.
 */
export class ImageValidationService
{
  /** Creates the application service with persistence and provider capabilities.
   * @param store - Semantic image-validation persistence port.
   * @param now - Controller clock in epoch milliseconds.
   * @param tartFactsForRevision - Optional provider lookup for Tart evidence.
   * @param enabledExecutionMode - Execution modes accepted by this process.
   * @param hyperVFactsForRevision - Optional provider lookup for Hyper-V evidence.
   * @param proofMatchers - Provider-specific image evidence comparisons.
   */
  public constructor(
    private readonly store: ImageValidationStore,
    private readonly now: () => number = Date.now,
    private readonly tartFactsForRevision?: (input: TartRuntimeFactsRequest) => Promise<TartRuntimeFacts>,
    private readonly enabledExecutionMode?: ImageValidationExecutionSelection,
    private readonly hyperVFactsForRevision?: (input: HyperVRuntimeFactsRequest) => Promise<HyperVRuntimeFacts>,
    private readonly proofMatchers: ValidationProofMatchers = { tart: (): false => false, hyperV: (): false => false },
  )
  {}

  /** Validates and atomically schedules an image qualification request.
   * @param input - Requested image version, actor, network, storage, and resources.
   * @returns The durable scheduling receipt.
   */
  public async schedule(
    input: ScheduleImageValidation,
  ): Promise<ImageValidationReceipt>
  {
    const receipt: ImageValidationReceipt | undefined = await this.scheduleInternal(input);
    if (!receipt)

      {
        throw new Error("Initial validation scheduling produced no receipt");
      }
    return receipt;
  }

  /** Runs scheduling rules for a new request or an existing blocked request.
   * @param input - Original accepted request.
   * @param retry - Existing validation identity and frozen contract, if retrying.
   * @returns The new durable receipt, or no receipt when retry conditions changed.
   */
  private async scheduleInternal(
    input: ScheduleImageValidation,
    retry?: RetryImageValidation,
  ): Promise<ImageValidationReceipt | undefined>
  {
    const context: ImageValidationContext = await this.store.loadContext(input);
    const consumer: ImageValidationContext["consumer"] = context.consumer;
    const target: ImageValidationContext["target"] = context.target;
    const deny: ImageValidationContext["deny"] = context.deny;
    let network: ImageValidationContext["network"] = context.network;
    if (retry)
    {
      if (retry.deadlineMs <= this.now())
      {
        return;
      }
      network = await this.store.frozenNetwork(String(retry.contract.networkRevisionId));
      if (
        !target ||
        target.runtimeIdentityId !== retry.contract.runtimeIdentityId ||
        target.connectionRevisionId !== retry.contract.connectionRevisionId
      )

        {
          return;
        }
    }
    if (!consumer || consumer.status !== "active" || consumer.role !== "admin")

      {
        throw new RangeError("Administrator identity is unavailable");
      }
    if (
      !network ||
      network.status !== "active" ||
      network.currentRevisionId === null
    )

      {
        throw new RangeError("Network profile has no active immutable revision");
      }
    if (!target)

      {
        throw new RangeError(
        "No registered node matches this artifact and connection",
      );
      }
    if (
      !executionEnabled(
        this.enabledExecutionMode,
        object(target.runtimeConfiguration, "node config").executionMode,
      )
    )
    {
      if (retry)
      {
        return;
      }
      throw new RangeError(
        "Node execution mode is disabled for new validation work",
      );
    }
    if (!deny)

      {
        throw new RangeError("Platform network deny revision is unavailable");
      }
    const authorization: Record<string, unknown> = object(
      consumer.authorization,
      "consumer authorization",
    );
    const permitted: (key: string, id: string) => boolean = (key: string, id: string): boolean =>
      authorization[key] === "all" ||
      stringArray(authorization[key]).includes(id);
    if (!permitted("nodeIds", String(target.nodeId)))

      {
        throw new RangeError("Node is not authorized for validation");
      }
    if (!permitted("imageIds", String(target.imageId)))

      {
        throw new RangeError("Image is not authorized for validation");
      }
    if (!permitted("networkProfileIds", input.networkProfileId))

      {
        throw new RangeError("Network profile is not authorized for validation");
      }
    const caps: Record<string, unknown> = object(target.capabilities, "node capabilities");
    const recipe: Record<string, unknown> = object(
      target.accessRecipe,
      "artifact access contract",
    );
    const nodeAccess: string[] = stringArray(caps.supportedAccess);
    const accessProtocols: string[] = stringArray(recipe.accessProtocols);
    const noAccess: boolean =
      target.backendKind === "docker" &&
      supportsContainerEntrypoint(
        object(target.requirements, "artifact requirements"),
        recipe,
      );
    const networkPolicy: Record<string, unknown> = object(network.policy, "network policy");
    // Validation runs have no Ticket or project endpoint to own this exit.
    if (networkPolicy.exit !== undefined)
    {
        throw new RangeError("Image validation cannot provide a designated workspace exit");
    }
    const declaredEgress: ValidationEgressDestination[] = networkDestinationSchema
      .array()
      .parse(networkPolicy.allowedEgress);
    if (
      target.backendKind !== "docker" &&
      declaredEgress.some(isHostScopedEgress)
    )

      {
        throw new RangeError(
        "Host-scoped egress is available only for Docker validation",
      );
      }
    const bindings: ValidationStorageBinding[] = [];
    for (const [index, request] of input.storage.entries())
    {
      if (!permitted("storageProfileIds", request.storageProfileId))

        {
          throw new RangeError("Storage profile not authorized for validation");
        }
      const frozen: unknown | undefined =
        retry && Array.isArray(retry.contract.storageBindings)
          ? retry.contract.storageBindings[index]
          : undefined;
      const profile: ValidationStorageProfile | undefined = frozen
        ? await this.store.frozenStorage(
            request.storageProfileId,
            String(JsonObject.parse(frozen).storageProfileRevisionId),
          )
        : context.storageProfiles.get(request.storageProfileId);
      if (
        !profile ||
        profile.status !== "active" ||
        !profile.currentRevisionId
      )

        {
          throw new RangeError("Storage profile unavailable");
        }
      const config: Record<string, unknown> = object(profile.configuration, "storage config");
      const subpaths: string[] = stringArray(config.allowedSubpaths),
        modes: string[] = stringArray(config.allowedModes);
      if (
        !modes.includes(request.mode) ||
        (request.authorizedSubpath === "." &&
          (profile.protocol !== "smb" || !subpaths.includes("."))) ||
        !subpaths.some(
          (p: string): boolean =>
            request.authorizedSubpath === p ||
            request.authorizedSubpath.startsWith(p.replace(/\/$/, "") + "/"),
        )
      )

        {
          throw new RangeError("Storage path or mode exceeds authorization");
        }
      runtimeStorageMountSchema.parse({
        grantId: `validation:${index}`,
        revisionId: profile.currentRevisionId,
        approvedSourceRef: config.sourceRef,
        authorizedSubpath: request.authorizedSubpath,
        protocol: profile.protocol,
        secretVersionRef: profile.secretVersionRef,
        target: request.mountPath,
        mode: request.mode,
      });
      if (
        !stringArray(caps.verifiedStorageProfileRevisionIds).includes(
          String(profile.currentRevisionId),
        )
      )

        {
          throw new RangeError("Storage revision not verified on Node");
        }
      bindings.push({
        storageProfileId: request.storageProfileId,
        storageProfileRevisionId: String(profile.currentRevisionId),
        profileVersion: Number(profile.version),
        protocol: String(profile.protocol),
        sourceReference: String(config.sourceRef),
        authorizedSubpath: request.authorizedSubpath,
        mountPath: request.mountPath,
        mode: request.mode,
        secretVersionReference:
          typeof profile.secretVersionRef === "string"
            ? profile.secretVersionRef
            : null,
      });
    }
    const requested: ScheduleImageValidation["resources"]["request"] = input.resources.request;
    const isTart: boolean = target.backendKind === "tart";
    const isHyperV: boolean = target.backendKind === "hyperv";
    const isVm: boolean = isTart || isHyperV;
    if (
      isTart &&
      networkPolicy.tartMode !== undefined &&
      networkPolicy.tartMode !== "trusted_nat" &&
      networkPolicy.tartMode !== "isolated"
    )

      {
        throw new RangeError("Invalid Tart network mode");
      }
    const trustedNat: boolean =
      isHyperV || (isTart && networkPolicy.tartMode !== "isolated");
    const dockerBridge: boolean = !isVm && networkPolicy.dockerMode === "bridge";
    const unfiltered: boolean = trustedNat || dockerBridge;
    const realDocker: boolean =
      target.backendKind === "docker" &&
      object(target.runtimeConfiguration, "node config").executionMode === "docker";
    if (input.startupTools?.length)
    {
      const profile: unknown = object(target.runtimeConfiguration, "node config").runtimeProfile;
      if (!realDocker || target.guestOs !== "linux" || !profile || typeof profile !== "object" || !("toolSession" in profile) || !profile.toolSession)
      {
        throw new RangeError("The validation node does not provide a managed startup tool session");
      }
    }
    let tartProofVerified: boolean = !isTart;
    if (isTart && this.tartFactsForRevision)
    {
      try
      {
        const facts: TartRuntimeFacts = await this.tartFactsForRevision({
          installationId: String(target.installationId),
          runtimeIdentityId: String(target.runtimeIdentityId),
          connectionRevisionId: String(target.connectionRevisionId),
          nodeId: String(target.nodeId),
          config: object(target.runtimeConfiguration, "node config"),
        });
        tartProofVerified = this.proofMatchers.tart(facts, {
          nativeRuntimeNamespaceId: String(target.nativeRuntimeNamespaceId),
          artifactRef: String(target.artifactReference),
          digest: String(target.contentDigest),
          architecture: String(target.architecture),
          guestOs: String(target.guestOs),
        });
      } catch
      {
        tartProofVerified = false;
      }
    }
    let hyperVProofVerified: boolean = !isHyperV;
    if (isHyperV && this.hyperVFactsForRevision)
    {
      try
      {
        const facts: HyperVRuntimeFacts = await this.hyperVFactsForRevision({
          installationId: String(target.installationId),
          runtimeIdentityId: String(target.runtimeIdentityId),
          connectionRevisionId: String(target.connectionRevisionId),
          nodeId: String(target.nodeId),
          config: object(target.runtimeConfiguration, "node config"),
        });
        hyperVProofVerified = this.proofMatchers.hyperV(facts, {
          nativeRuntimeNamespaceId: String(target.nativeRuntimeNamespaceId),
          artifactRef: String(target.artifactReference),
          digest: String(target.contentDigest),
          architecture: String(target.architecture),
          guestOs: String(target.guestOs),
        });
      } catch
      {
        hyperVProofVerified = false;
      }
    }
    const minimum: ImageMinimumResources = {
      cpuMillis: Number(target.minimumCpuMillis),
      memoryMiB: Number(target.minimumMemoryMiB),
      scratchMiB: Number(target.minimumScratchMiB),
    };
    if (
      input.resources.limit.cpuMillis !== requested.cpuMillis ||
      input.resources.limit.memoryMiB !== requested.memoryMiB ||
      input.resources.limit.scratchMiB !== requested.scratchMiB ||
      requested.cpuMillis < minimum.cpuMillis ||
      requested.memoryMiB < minimum.memoryMiB ||
      requested.scratchMiB < minimum.scratchMiB ||
      input.resources.isolation !==
        (isVm ? "virtual_machine" : "shared_kernel") ||
      input.resources.accelerators.length > 0
    )

      {
        throw new RangeError(
        "Docker validation resources must meet artifact minimums and use equal v1 request/limit without unverified accelerators",
      );
      }
    if (dockerBridge && !noAccess)

      {
        throw new RangeError(
        "Docker bridge recipe has no published access endpoint",
      );
      }
    const expiry: number =
      typeof caps.expiresAt === "string"
        ? Date.parse(caps.expiresAt)
        : Number.NaN;
    const block: boolean =
      caps.cpuHardLimit !== "verified" ||
      caps.memoryHardLimit !== "verified" ||
      (!unfiltered && caps.networkPolicyEnforcement !== "verified") ||
      (input.resources.scratchEnforcement === "required" &&
        caps.scratchHardLimit !== "verified") ||
      caps.capacity === undefined ||
      (!unfiltered &&
        (!Array.isArray(caps.verifiedNetworkProfileRevisionIds) ||
          !caps.verifiedNetworkProfileRevisionIds.includes(
            String(network.currentRevisionId),
          ))) ||
      !stringArray(caps.architectures).includes(String(target.architecture)) ||
      !stringArray(caps.guestOs).includes(String(target.guestOs)) ||
      !stringArray(caps.resourceKinds).includes(isVm ? "vm" : "container") ||
      (!noAccess &&
        !accessProtocols.some((protocol: string): boolean => nodeAccess.includes(protocol))) ||
      (realDocker
        ? !validAttestedCapability(caps)
        : !Number.isFinite(expiry) || expiry <= this.now()) ||
      target.nodeAdmission !== "enabled" ||
      target.machineAdmission !== "enabled" ||
      !target.connectionEnabled ||
      target.nodeHealth !== "healthy" ||
      !isNodeObservationFresh(target.nodeObservedAtMs, this.now()) ||
      target.machinePower !== "on";
    let blockReason: string | null =
      isHyperV && !hyperVProofVerified
        ? "hyperv_template_proof_unavailable_or_mismatched"
        : isTart && !tartProofVerified
          ? "tart_template_proof_unavailable_or_mismatched"
          : block
            ? "node_capacity_or_network_capability_unverified"
            : null;
    if (
      isVm &&
      (input.storage.length > 0 ||
        requested.cpuMillis % 1000 !== 0 ||
        input.resources.scratchEnforcement === "required" ||
        !hasFixedSshEndpoint(accessProtocols, recipe.ports) ||
        recipe.discovery !== "guest_ipv4" ||
        recipe.readiness !== "authenticated_ssh")
    )

      {
        blockReason = isHyperV
        ? "hyperv_validation_request_unsupported"
        : "tart_validation_request_unsupported";
      }
    if (!block)
    {
      const capacity: Record<string, unknown> = JsonObject.parse(caps.capacity) as Record<
        string,
        unknown
      >;
      if (
        ["cpuMillis", "memoryMiB", "scratchMiB"].some(
          (key: string): boolean =>
            typeof capacity[key] !== "number" ||
            Number(capacity[key]) < requested[key as keyof typeof requested],
        )
      )

        {
          blockReason = "node_capacity_or_network_capability_unverified";
        }
    }
    const time: number = this.now();
    const validationId: string = retry?.id ?? randomUUID();
    const allocationId: string = randomUUID();
    const claimId: string = randomUUID();
    const operationId: string = randomUUID();
    const contract: Record<string, unknown> = {
      imageVersionId: input.versionId,
      imageArtifactId: input.imageArtifactId,
      backendKind: target.backendKind,
      environmentKind: target.environmentKind,
      variant: target.variant,
      digest: target.contentDigest,
      artifactRef: target.artifactReference,
      manifest: object(target.manifest, "image manifest"),
      requirements: object(target.requirements, "artifact requirements"),
      access: recipe,
      runtimeIdentityId: target.runtimeIdentityId,
      platformDenyRevisionId: deny.id,
      managementDenyRules: deny.managementDenyRules,
      architecture: target.architecture,
      guestOs: target.guestOs,
      ...(isTart ? { tartTemplateProofVerified: tartProofVerified } : {}),
      nodeId: input.nodeId,
      nodeCapabilities: caps,
      connectionRevisionId: target.connectionRevisionId,
      networkProfileId: input.networkProfileId,
      networkRevisionId: network.currentRevisionId,
      networkPolicy,
      storageBindings: bindings.map((binding: ValidationStorageBinding): AcceptedValidationStorageBinding => ({
        storageProfileId: binding.storageProfileId,
        storageProfileRevisionId: binding.storageProfileRevisionId,
        profileVersion: binding.profileVersion,
        protocol: binding.protocol,
        sourceRef: binding.sourceReference,
        authorizedSubpath: binding.authorizedSubpath,
        mountPath: binding.mountPath,
        mode: binding.mode,
        secretVersionRef: binding.secretVersionReference,
      })),
      resources: input.resources,
      minimumResources: minimum,
      deadlineSeconds: input.deadlineSeconds,
      request: input,
      network: {
        grantId: `validation:${validationId}`,
        networkProfileRevisionId: network.currentRevisionId,
        platformDenyRevisionId: deny.id,
        mode: trustedNat
          ? "trusted_nat"
          : isTart
            ? "isolated_vm"
            : "isolated_bridge",
        ipv6: trustedNat ? "not_enforced" : networkPolicy.ipv6,
        allowedEgress: unfiltered ? [] : declaredEgress,
        allowedIngressSourceCidrs: unfiltered
          ? []
          : networkPolicy.allowedIngressSourceCidrs,
        enforcement: dockerBridge
          ? "docker_bridge"
          : trustedNat
            ? isHyperV
              ? "hyperv_nat"
              : "tart_nat"
            : isTart
              ? "tart_agent"
              : "docker_iptables",
        verificationRequired: !unfiltered,
        managementDenyRules: unfiltered
          ? []
          : deny.managementDenyRules,
      },
      storage: bindings.map((b: ValidationStorageBinding, index: number): ValidationStorageGrant => ({
        grantId: `validation:${validationId}:${index}`,
        grantRevision: 1,
        storageProfileRevisionId: b.storageProfileRevisionId,
        protocol: b.protocol,
        approvedSourceRef: b.sourceReference,
        authorizedSubpath: b.authorizedSubpath,
        mountPath: b.mountPath,
        mode: b.mode,
        secretVersionReference: b.secretVersionReference,
      })),
    };
    if (retry && blockReason)
    {
      return;
    }
    const result: ImageValidationReservation = await this.store.persistSchedule({
      request: input,
      context: { ...context, network },
      bindings,
      contract: retry?.contract ?? {
        ...contract,
        selectionHash: hash(JSON.stringify(contract)),
      },
      blockReason,
      ids: { validationId, allocationId, claimId, operationId },
      now: time,
      deadlineMs: retry?.deadlineMs ?? time + input.deadlineSeconds * 1000,
      ...(retry ? { retry: true } : {}),
    });
    return {
      validationId,
      allocationId: result.reserved ? allocationId : null,
      operationId: result.reserved ? operationId : null,
      state: "queued",
      scheduler: result.reserved ? "queued" : "blocked",
      blockReason: result.reserved
        ? null
        : result.reservationConflict
          ? "admission_or_authorization_changed_before_reservation"
          : (blockReason ?? "insufficient_validation_capacity"),
      testOutcome: "pending",
      cleanupStatus: "pending",
      deadlineMs: retry?.deadlineMs ?? time + input.deadlineSeconds * 1000,
    };
  }

  /** Retries blocked validations without changing their identity or deadline.
   */
  public async retryBlocked(): Promise<void>
  {
    const failures: unknown[] = [];
    for (const validation of await this.store.blockedRuns())
    {
      try
      {
        const contract: Record<string, unknown> = object(validation.acceptedContract, "validation contract");
        if (validation.deadlineMs <= this.now())
        {
          continue;
        }
        await this.scheduleInternal(
          contract.request as ScheduleImageValidation,
          { id: validation.id, contract, deadlineMs: validation.deadlineMs },
        );
      }
      catch (error)
      {
        try
        {
          await this.noteRetryFailure(error, validation.id);
        }
        catch (failure)
        {
          failures.push(failure);
        }
      }
    }
    if (failures.length === 1)
    {
      throw failures[0];
    }
    if (failures.length > 1)
    {
      throw new AggregateError(failures, "Blocked image validation retries failed");
    }
  }

  /** Keeps a retry blocked only for known request or admission failures.
   * @param error - Rejected retry operation.
   * @param id - Existing validation identity.
   */
  private async noteRetryFailure(error: unknown, id: string): Promise<void>
  {
    if (!(error instanceof RangeError))
    {
      throw error;
    }
    await this.store.noteBlocked(id, this.now());
  }

  /** Requests cancellation of a validation through the persistence port.
   * @param id - Durable validation identity.
   * @returns Completion of the termination request.
   */
  public cancel(id: string): Promise<unknown>
  {
    return this.store.terminate(id, "cancelled");
  }

  /** Reads a validation view by its durable identity.
   * @param id - Durable validation identity.
   * @returns The existing validation view, if present.
   */
  public get(id: string): Promise<unknown>
  {
    return this.store.getValidation(id);
  }
}
