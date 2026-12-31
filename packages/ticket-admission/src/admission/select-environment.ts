import type { WorkspaceAdmission } from "@hitchlet/contracts/ticket-admission";
import {
    ExactAcquireRequestSchema,
    type EnvironmentAcquireRequest,
    type ExactAcquireRequest,
    type ProjectBaseLocation,
    type ManagedNetworkSelection,
    workspacePlatform,
} from "@hitchlet/contracts";
import { ConsumerAuthorizationSchema } from "@hitchlet/contracts/admin";
import { AdmissionLimitError, ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
    AdmissionCandidate,
    AdmissionFactsPort,
    EnvironmentChoice,
    NetworkAdmission,
    PreparedAdmission,
    ConsumerAdmissionFacts,
    RequestAdmissionPort,
} from "@hitchlet/contracts/ticket-admission";
import { prepareAdmission, selectNetwork, type NetworkIntent, type AdmissionPreparationOptions } from "./prepare.js";

/** Candidate assessment shared with the ordinary admission preview. */
type Assessment = RequestAdmissionPort["candidates"];

/** Selected frozen terms and current matching result. */
interface Selected
{
    /** Application evaluated by the ordinary commitment path. */
    readonly prepared: PreparedAdmission;
    /** Candidate decisions from this selection pass. */
    readonly candidates: readonly AdmissionCandidate[];
}

/**
 * Resolves preferences before the ordinary Ticket commitment.
 * @param consumerId - Authenticated applicant.
 * @param input - Validated environment and optional preferences.
 * @param facts - Current publication, network and inventory sources.
 * @param options - Admission clock and identity source.
 * @param assess - Ordinary candidate matcher.
 * @returns Frozen application and its current candidate decisions.
 */
export async function selectEnvironment(
    consumerId: string,
    input: EnvironmentAcquireRequest,
    facts: AdmissionFactsPort,
    options: AdmissionPreparationOptions,
    assess: Assessment,
): Promise<Selected>
{
    const consumer: ConsumerAdmissionFacts | undefined = await facts.consumer(consumerId);
    if (!consumer?.active)
    {
        throw new ApplicationError("not_found");
    }
    const auth: ReturnType<typeof ConsumerAuthorizationSchema.parse> =
        ConsumerAuthorizationSchema.parse(consumer.authorization);
    const selectedNetwork: EnvironmentAcquireRequest["network"] = input.network;
    const selection: ManagedNetworkSelection | undefined = selectedNetwork && "mode" in selectedNetwork ? selectedNetwork : undefined;
    const managed: NetworkIntent | undefined = await selectNetwork(options, consumerId, selection);
    const workspace: WorkspaceAdmission | undefined = input.workspace
        ? await options.selectWorkspace?.(consumerId, input.workspace)
        : undefined;
    if (input.workspace && !workspace)
    {
        throw new ApplicationError("environment_unsupported");
    }
    const engineId: string | undefined = input.placement?.engineId;
    const required: NetworkAdmission | undefined = managed?.required ? managed.plan : undefined;
    const resourceNodes: readonly string[] | undefined = workspace
        ? Object.keys(workspace.bases).filter((nodeId: string): boolean => required === undefined || required.nodeIds.includes(nodeId))
        : required?.nodeIds;
    const eligibleNodes: readonly string[] | undefined = resourceNodes?.filter(
        (nodeId: string): boolean => (engineId === undefined || nodeId === engineId) &&
          (auth.nodeIds === "all" || auth.nodeIds.includes(nodeId)),
    );
    if (eligibleNodes?.length === 0)
    {
        throw new ApplicationError("environment_unsupported");
    }
    if (engineId && auth.nodeIds !== "all" && !auth.nodeIds.includes(engineId))
    {
        throw new ApplicationError("environment_unsupported");
    }
    const [choices, networkProfileId]: [readonly EnvironmentChoice[] | undefined, string | undefined] = await Promise.all([
        facts.environmentChoices?.({
            consumerId,
            environment: input.environment,
            ...(auth.imageIds === "all" ? {} : { imageIds: auth.imageIds }),
            ...(eligibleNodes ? { nodeIds: eligibleNodes } : engineId ? { nodeIds: [engineId] } : auth.nodeIds === "all" ? {} : { nodeIds: auth.nodeIds }),
        }),
        input.networkProfileId ??
        (selectedNetwork && "profileId" in selectedNetwork ? selectedNetwork.profileId : undefined) ??
            facts.defaultNetworkProfile?.(auth.networkProfileIds === "all" ? undefined : auth.networkProfileIds),
    ]);
    if (!networkProfileId || !choices?.length)
    {
        throw new ApplicationError("environment_unsupported");
    }

    let waiting: Selected | undefined;
    let ready: Selected | undefined;
    const assessedRequests: Set<string> = new Set<string>();
    let limit: AdmissionLimitError | undefined;
    for (const choice of choices)
    {
        if (ready && !choice.cached)
        {
            break;
        }
        if (required && choice.kind === "vm" && choice.os !== "linux" &&
            (choice.os !== "macos" || !required.macosGuestNodeIds?.length))
        {
            continue;
        }
        const projectNodes: readonly string[] | undefined = workspace && eligibleNodes?.filter(
            (nodeId: string): boolean => projectBaseMatches(workspace.bases[nodeId]!, choice),
        );
        if (projectNodes?.length === 0)
        {
            continue;
        }
        const request: ExactAcquireRequest | undefined = exactRequest(input, choice, networkProfileId, projectNodes ?? eligibleNodes);
        if (!request)
        {
            continue;
        }
        const key: string = JSON.stringify(request);
        if (assessedRequests.has(key))
        {
            continue;
        }
        assessedRequests.add(key);
        let prepared: PreparedAdmission;
        try
        {
            prepared = await prepareAdmission(consumerId, request, facts, options, choice, choice.kind === "container" || required || input.projectServices ? managed : undefined, workspace, input);
        }
        catch (error)
        {
            if (error instanceof AdmissionLimitError)
            {
                limit ??= error;
                continue;
            }
            if (error instanceof ApplicationError && error.code === "environment_unsupported")
            {
                continue;
            }
            throw error;
        }
        const candidates: readonly AdmissionCandidate[] = await assess(prepared);
        if (candidates.some(({ decision, imageCached }: AdmissionCandidate) => imageCached && decision.reasonCodes.length === 0))
        {
            return { prepared, candidates };
        }
        if (!ready && candidates.some(({ decision }: AdmissionCandidate) => decision.reasonCodes.length === 0))
        {
            ready = { prepared, candidates };
        }
        if (!waiting && candidates.some(({ decision }: AdmissionCandidate) => decision.environmentMatches))
        {
            waiting = { prepared, candidates };
        }
    }
    const selected: Selected | undefined = ready ?? waiting;
    if (selected)
    {
        return selected;
    }
    throw limit ?? new ApplicationError("environment_unsupported");
}

/**
 * Maps one published artifact's requirements into provisioning quantities.
 * @param input - Optional preferences from the applicant.
 * @param choice - Published artifact and its minimum requirements.
 * @param networkProfileId - Authorized network selection.
 * @param eligibleNodes - Nodes eligible for the selected workspace or network.
 * @returns An exact candidate, when its startup configuration is attainable.
 */
function exactRequest(
    input: EnvironmentAcquireRequest,
    choice: EnvironmentChoice,
    networkProfileId: string,
    eligibleNodes?: readonly string[],
): ExactAcquireRequest | undefined
{
    const request: EnvironmentAcquireRequest["resources"] = input.resources;
    const vm: boolean = choice.kind === "vm";
    const bootstrapCpu: number = Math.max(vm ? 1000 : 1, choice.minimum.cpuMillis);
    const cpu: number | undefined = amount(bootstrapCpu, request?.cpuMillis, vm ? 1000 : 1);
    const memory: number | undefined = amount(Math.max(1, choice.minimum.memoryMiB), request?.memoryMiB);
    const scratch: number | undefined = amount(choice.minimum.scratchMiB, request?.scratchMiB);
    if (cpu === undefined || memory === undefined || scratch === undefined || (vm && cpu % 1000 !== 0))
    {
        return undefined;
    }
    if (input.toolDisk && (!vm || choice.os !== "windows"))
    {
        return undefined;
    }
    const highestCpu: number | undefined = request?.cpuMillis?.maximum;
    const highestMemory: number | undefined = request?.memoryMiB?.maximum;
    const highestScratch: number | undefined = request?.scratchMiB?.maximum;
    const parsed: ReturnType<typeof ExactAcquireRequestSchema.safeParse> = ExactAcquireRequestSchema.safeParse({
        image: { versionId: choice.versionId },
        guestOs: choice.os,
        kind: choice.kind,
        networkProfileId,
        ...(eligibleNodes ? { allowedNodeIds: eligibleNodes } : input.placement ? { allowedNodeIds: [input.placement.engineId] } : {}),
        resources: {
            cpuMillis: cpu,
            memoryMiB: memory,
            scratchMiB: scratch,
            ...(!vm && highestCpu !== undefined ? { cpuLimitMillis: highestCpu } : {}),
            ...(!vm && highestMemory !== undefined ? { memoryLimitMiB: highestMemory } : {}),
            ...(highestScratch === undefined ? {} : { scratchEnforcement: "required" }),
            ...(input.toolDisk ? { toolDisk: input.toolDisk } : {}),
        },
        access: input.access ?? { protocol: choice.access },
        ...(input.capabilityQuery ? { capabilityQuery: input.capabilityQuery } : {}),
        ...(input.storage ? { storage: input.storage } : {}),
        ...(input.startupTools ? { startupTools: input.startupTools } : {}),
        ...(input.lease ? { lease: input.lease } : {}),
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.projectServices ? { projectServices: input.projectServices } : {}),
        ...(input.clientRef ? { clientRef: input.clientRef } : {}),
    });
    return parsed.success ? parsed.data as unknown as ExactAcquireRequest : undefined;
}

/**
 * Matches a prepared project disk to the guest platform and image kind.
 * @param base - Registered project disk location on this node.
 * @param choice - System image considered for the Ticket.
 * @returns Whether the image can mount this project disk.
 */
function projectBaseMatches(base: ProjectBaseLocation, choice: EnvironmentChoice): boolean
{
    return workspacePlatform(base) === choice.os &&
        choice.kind === (typeof base === "string" ? "container" : "vm");
}

/**
 * Applies one independent resource requirement to the artifact minimum.
 * @param minimum - Smallest actual startup quantity.
 * @param preference - Optional minimum, exact quantity and upper bound.
 * @param step - Actual startup resource granularity.
 * @returns A realizable startup quantity, when the preference permits one.
 */
function amount(minimum: number, preference: NonNullable<EnvironmentAcquireRequest["resources"]>["cpuMillis"], step: number = 1): number | undefined
{
    const requested: number = preference?.exact ?? Math.ceil(Math.max(minimum, preference?.minimum ?? minimum) / step) * step;
    return requested >= minimum && (preference?.maximum === undefined || requested <= preference.maximum)
        ? requested
        : undefined;
}
