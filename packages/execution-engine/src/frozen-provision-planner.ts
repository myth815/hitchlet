import { engineProjectDiskSchema, type EngineProjectDisk } from "@hitchlet/contracts/internal";
import { EngineStorageRevisionSchema, type EngineStorageRevision } from "@hitchlet/contracts/admin";
import {
  AcceptedAcquireRequestSchema,
  StartupToolsSchema,
  type AcceptedAcquireRequest,
  type ResourceContract,
  type StartupTool,
} from "@hitchlet/contracts";
import { ResourceContractSchema } from "@hitchlet/contracts/schemas";
import { dockerToolSessionSchema, supportsContainerEntrypoint } from "@hitchlet/contracts/internal";
import type {
  BoundProvisionContract,
  ClaimedOperation,
  ExecutionPort,
  FrozenProvisionInputs,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import { withResolvedProvisionMounts } from "@hitchlet/environments";
import { resolveProvisionNetwork, type ProvisionNetwork } from "@hitchlet/resources/network";
import {
  decodeProvisionMounts,
  restoreProvisionMounts,
  validateProvisionMounts,
  type ResolvedStorageMount,
} from "@hitchlet/resources/storage";
import { buildProvisionPlan } from "./provision-planning.js";
import { executionDefinitions, isExecutionMode, type ExecutionMode } from "./execution-registry.js";
import type { OperationWorkerStore } from "./operation-store.js";
import { objectValue, operationSubject, stringField, type OperationSubject } from "./operation-evidence.js";

/** Loads and binds the original provider plan without owning database rows. */
export class FrozenProvisionPlanner
{
  /**
   * Connects frozen facts and contract binding to native mount resolution.
   * @param store - Allocation plan facts and guarded contract write.
   * @param installationId - Controller installation bound to the operation.
   * @param now - Controller clock for the contract write.
   * @param resolveMounts - Optional native mount resolution.
   */
  public constructor(
    private readonly store: Pick<OperationWorkerStore, "provisionInputs" | "resolvedContract" | "bindResolvedContract">,
    private readonly installationId: string,
    private readonly now: () => number,
    private readonly resolveMounts: ExecutionPort["resolveMounts"],
  )
  {
  }

  /**
   * Resolves the original accepted request into the immutable provider plan.
   * @param op - Claimed operation and its frozen placement details.
   * @param operationId - Original provision identity, including during cleanup.
   * @returns The validated plan, bound to the original allocation.
   */
  public async resolve(
    op: ClaimedOperation,
    operationId: string,
  ): Promise<ProvisionPlan>
  {
    const inputs: FrozenProvisionInputs | undefined = await this.store.provisionInputs(
      op.allocationId,
    );
    if (!inputs)
    {
      throw new Error("Persisted provision inputs are incomplete");
    }
    const subject: OperationSubject = operationSubject(op);
    const frozen: Readonly<Record<string, unknown>> = inputs.acceptance;
    const frozenConfig: Readonly<Record<string, unknown>> =
      inputs.runtimeConfig;
    const frozenMode: unknown = frozenConfig.executionMode;
    const intentMode: unknown = op.intent.executionMode;
    if (
      isExecutionMode(frozenMode) &&
      isExecutionMode(intentMode) &&
      frozenMode !== intentMode
    )
    {
      throw new Error(
        "Frozen execution configuration disagrees with operation intent",
      );
    }
    const executionMode: ExecutionMode | undefined = isExecutionMode(frozenMode)
      ? frozenMode
      : isExecutionMode(intentMode)
        ? intentMode
        : undefined;
    if (!executionMode)
    {
      throw new Error("Persisted provision execution mode is unavailable");
    }
    const entrypointOnly: boolean =
      executionMode === "docker" &&
      supportsContainerEntrypoint(inputs.requirements, inputs.access);
    const vncImage: boolean = executionMode === "docker" &&
      Array.isArray(inputs.access.accessProtocols) && inputs.access.accessProtocols.includes("vnc");
    const platformUbuntu: boolean =
      executionMode === "hyperv" &&
      objectValue(inputs.requirements.bootstrap ?? {}).mechanism ===
        "hyperv-platform-ubuntu-v1";
    const accepted: Pick<AcceptedAcquireRequest, "resources" | "access" | "startupTools" | "managedNetwork" | "allowedNodeIds"> =
      subject.kind === "tenant"
        ? (AcceptedAcquireRequestSchema.parse(
            inputs.request,
          ) as unknown as AcceptedAcquireRequest)
        : {
            resources: ResourceContractSchema.parse(
              frozen.resources,
            ) as ResourceContract,
            access: {
              protocol:
                entrypointOnly || platformUbuntu
                  ? ("none" as const)
                  : vncImage ? "vnc" : "ssh",
            },
          };
    let runtimeProfile: unknown = frozenConfig.runtimeProfile;
    const startupTools: readonly StartupTool[] | undefined = subject.kind === "validation"
      ? StartupToolsSchema.optional().parse(objectValue(frozen.request ?? {}).startupTools)
      : accepted.startupTools;
    if (startupTools?.length)
    {
      if (executionMode !== "docker" || inputs.guestOs !== "linux")
      {
        throw new Error("The selected provider cannot supply startup tools");
      }
      const profile: Record<string, unknown> = objectValue(runtimeProfile);
      const session: ReturnType<typeof dockerToolSessionSchema.parse> = dockerToolSessionSchema.parse(profile.toolSession);
      const requested: string[] = startupTools.map(({ toolId, version }: StartupTool): string => toolId + "@" + version);
      const required: string[] = [...new Set<string>([...requested, ...session.required])];
      runtimeProfile = { ...profile, toolSession: dockerToolSessionSchema.parse({ ...session, required }) };
    }
    const engineStorage: EngineStorageRevision | undefined = EngineStorageRevisionSchema.optional().parse(
      objectValue(frozen.engineStorage ?? {})[inputs.nodeId],
    );
    const workspace: Record<string, unknown> | undefined = frozen.workspace === undefined ? undefined : objectValue(frozen.workspace);
    const retainedProjectStorage: EngineStorageRevision | undefined = EngineStorageRevisionSchema.optional().parse(workspace?.retainedStorage);
    if (retainedProjectStorage && workspace?.retainedRuntimeId !== inputs.runtimeIdentityId)
    {
      throw new Error("Saved workspace belongs to another runtime");
    }
    const nativeBase: unknown = workspace === undefined ? undefined : objectValue(workspace.bases)[inputs.nodeId];
    const projectDisk: EngineProjectDisk | undefined = workspace === undefined ? undefined : engineProjectDiskSchema.parse({
      id: workspace.id,
      consumerId: workspace.consumerId,
      base: typeof nativeBase === "string"
        ? { version: workspace.versionId, directory: nativeBase }
        : { ...objectValue(nativeBase), version: workspace.versionId },
      source: retainedProjectStorage ? "saved" : "new",
      disposition: inputs.workspaceDisposition ?? (retainedProjectStorage ? "save" : "discard"),
    });
    const network: Record<string, unknown> = objectValue(frozen.network);
    const storage: Record<string, unknown>[] = Array.isArray(frozen.storage)
      ? frozen.storage.map(objectValue)
      : [];
    const requirementsRow: Readonly<Record<string, unknown>> =
      inputs.requirements;
    const requirements: Record<string, unknown> = objectValue(
      requirementsRow.bootstrap ?? {
        mechanism: "simulator",
        contractVersion: "1",
        identityReset: true,
      },
    );
    const accessRecipe: Readonly<Record<string, unknown>> = inputs.access;
    const selectionHash: string = stringField(frozen.selectionHash);
    const boundId: string | null = inputs.resolvedContractId;
    const bound: BoundProvisionContract | undefined = boundId === null ? undefined : await this.store.resolvedContract(boundId);
    let mounts: ResolvedStorageMount[] = boundId === null
      ? decodeProvisionMounts(storage)
      : restoreProvisionMounts(bound?.storageBindings);
    const attachment: (typeof executionDefinitions)[ExecutionMode]["network"] = executionDefinitions[executionMode].network;
    const networkContract: ProvisionNetwork = resolveProvisionNetwork(network, attachment);
    const project: ProvisionNetwork["tartProject"] = networkContract.tartProject;
    const isolatedProject: boolean = attachment.isolatedProject && networkContract.mode === "isolated_vm" && !!accepted.managedNetwork;
    if (isolatedProject !== !!project || (project && (
      inputs.guestOs !== "linux" || accepted.managedNetwork?.networkId !== project.networkId ||
      op.nodeId !== inputs.nodeId || !project.nodeIds.includes(inputs.nodeId) ||
      (accepted.allowedNodeIds && !accepted.allowedNodeIds.includes(inputs.nodeId)) ||
      frozen.exitFingerprint !== project.exit?.fingerprint)))
    {
      throw new Error("Isolated Tart network no longer matches its original placement");
    }
    const binding: string = stringField(op.connectionRevisionId);
    const checkout: FrozenProvisionInputs["checkout"] = inputs.checkout;
    if (checkout && (subject.kind !== "tenant" || checkout.fence.ticketId !== subject.ticketId ||
      checkout.fence.allocationId !== op.allocationId || checkout.fence.generation !== op.generation ||
      checkout.fence.operationId !== operationId))
      {
        throw new Error("Checkout reservation no longer matches its original provision identity");
      }
    let plan: ProvisionPlan = buildProvisionPlan({
      executionMode,
      compute: {
        resources: accepted.resources,
        artifactId: stringField(op.imageArtifactId),
        artifactRef: inputs.artifactRef,
        artifactDigest: inputs.artifactDigest,
        guestOS: inputs.guestOs,
        architecture: inputs.architecture,
        requirements: requirementsRow,
      },
      plan: {
        deadlineMs: op.deadlineMs,
        ...(subject.kind === "tenant" && accepted.managedNetwork && attachment.guestProject
          ? { guestProject: { ticketId: subject.ticketId, networkId: accepted.managedNetwork.networkId } }
          : {}),
        ...(engineStorage ? { engineStorage } : {}),
        ...(projectDisk ? { projectDisk } : {}),
        ...(retainedProjectStorage ? { retainedProjectStorage } : {}),
        runtimeConfig: {
          ...frozenConfig,
          ...(startupTools?.length ? { runtimeProfile, requestedStartupTools: startupTools } : {}),
          executionMode,
          ...(platformUbuntu ? { managedHyperVUbuntu: op.intent.managedHyperVUbuntu === true } : {}),
        },
        identity: {
          installationId: this.installationId,
          allocationId: op.allocationId,
          generation: op.generation,
          operationId,
          purpose: subject.kind,
          controlVersion: op.controlVersion,
          runtimeIdentityId: inputs.runtimeIdentityId,
          connectionRevisionId: binding,
        },
        accessProtocol: accepted.access.protocol,
        bootstrap: {
          mechanism: stringField(requirements.mechanism),
          contractVersion: stringField(requirements.contractVersion),
          identityReset: requiredTrue(requirements.identityReset),
        },
        access: {
          accessProtocols: stringList(
            accessRecipe.accessProtocols ?? [accepted.access.protocol],
          ) as ("ssh" | "rdp" | "vnc")[],
          ports: numberList(
            accessRecipe.ports ?? [
              accepted.access.protocol === "ssh" ? 22 : accepted.access.protocol === "vnc" ? 5900 : 3389,
            ],
          ),
          account:
            typeof accessRecipe.account === "string"
              ? accessRecipe.account
              : "simulator",
          allowedSourceCidrs: stringList(accessRecipe.allowedSourceCidrs ?? []),
          discovery:
            typeof accessRecipe.discovery === "string"
              ? accessRecipe.discovery
              : "simulator",
          readiness:
            typeof accessRecipe.readiness === "string"
              ? accessRecipe.readiness
              : "simulator",
        },
      },
      components: {
        boundId,
        nodeId: inputs.nodeId,
        selectionHash,
        network: networkContract,
        mounts,
        ...(checkout ? { checkout } : {}),
      },
    });
    if (
      boundId === null &&
      mounts.length &&
      (executionMode === "docker" ||
        executionMode === "tart" ||
        executionMode === "hyperv")
    )
    {
      if (!this.resolveMounts)
      {
        throw new Error("Runtime storage facts unavailable");
      }
      mounts = validateProvisionMounts(
        await this.resolveMounts(plan),
      );
      plan = withResolvedProvisionMounts(plan, inputs.nodeId, mounts);
    }
    const { id: contractId, contractHash }: ProvisionPlan["resolved"] = plan.resolved;
    if (boundId !== null)
    {
      if (
        !bound ||
        bound.contractHash !== contractHash ||
        bound.selectionHash !== selectionHash ||
        bound.nodeId !== inputs.nodeId
      )
      {
        throw new Error("Resolved contract identity mismatch");
      }
      return plan;
    }
    const now: number = this.now();
    await this.store.bindResolvedContract({
      contractId,
      selectionHash,
      now,
      networkRevisionId: networkContract.revisionId,
      denyRevisionId: stringField(network.platformDenyRevisionId),
      contractHash,
      storageBindings: mounts,
      networkBinding: network,
      allocationId: op.allocationId,
      generation: op.generation,
      controlVersion: op.controlVersion,
      operationId,
      operationVersion: op.version,
      nodeVersion: inputs.nodeVersion,
      subjectVersion: inputs.subjectVersion,
      ownerToken: stringField(op.ownerToken),
    });
    return plan;
  }
}

/**
 * Validates the strings used by the frozen access recipe.
 * @param value - Value from the frozen recipe.
 * @returns The recorded list of strings.
 */
function stringList(value: unknown): string[]
{
  if (!Array.isArray(value) || value.some((item: unknown) => typeof item !== "string"))
  {
    throw new Error("Persisted string list is invalid");
  }
  return value as string[];
}
/**
 * Reads recorded integer ports from the frozen recipe.
 * @param value - Value from the frozen recipe.
 * @returns The recorded integer list, or an empty list for an invalid record.
 */
function numberList(value: unknown): number[]
{
  return Array.isArray(value) && value.every(Number.isSafeInteger)
    ? (value as number[])
    : [];
}
/**
 * Validates the recorded identity reset requirement.
 * @param value - Frozen identity reset field.
 * @returns The literal verified true value.
 */
function requiredTrue(value: unknown): true
{
  if (value !== true)
  {
    throw new Error("Persisted verification requirement is missing");
  }
  return true;
}
