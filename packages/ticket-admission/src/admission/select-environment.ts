import type { WorkspaceAdmission } from "@hitchlet/contracts/ticket-admission";
import {
    ExactAcquireRequestSchema,
    type EnvironmentAcquireRequest,
    type ExactAcquireRequest,
    type ManagedNetworkSelection,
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
import { compareEnvironmentPlacement, readEnvironmentDisks, type EnvironmentDisks } from "@hitchlet/scheduling";
import { prepareAdmission, selectNetwork, type NetworkIntent, type AdmissionPreparationOptions, type EnvironmentApplication } from "./prepare.js";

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

/** An application and the placement used to rank it against other image variants. */
interface RankedSelection extends Selected
{
    /** Best candidate with the required level of availability. */
    readonly best: AdmissionCandidate;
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
    input: EnvironmentApplication,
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
    const checkout: unknown = "checkout" in input ? input.checkout : undefined;
    const deferred: boolean = !!checkout && typeof checkout === "object" && "mode" in checkout && checkout.mode === "new";
    const resolved: EnvironmentDisks | undefined = !deferred && options.resolveEnvironmentDisks
        ? await options.resolveEnvironmentDisks(consumerId, input)
        : undefined;
    const restore: unknown = "restoreExecution" in input ? input.restoreExecution : undefined;
    const disks: EnvironmentDisks | undefined = resolved && readEnvironmentDisks(checkout
        ? { ...resolved, restoreExecution: restore ?? "off" } : resolved);
    if (checkout && !deferred && (!disks || !matchesSavedCheckout(checkout, disks)))
    {
        throw new ApplicationError("environment_unsupported");
    }
    const system: EnvironmentDisks["system"] | undefined = disks?.system;
    const requestedEnvironment: EnvironmentAcquireRequest["environment"] | undefined = "environment" in input ? input.environment : undefined;
    if (system && ((requestedEnvironment?.mode === "image" && requestedEnvironment.versionId !== system.imageVersionId) ||
        (requestedEnvironment?.mode === "requirements" && requestedEnvironment.os !== system.os)))
    {
        throw new ApplicationError("environment_unsupported");
    }
    const workspace: WorkspaceAdmission | undefined = input.workspace && !disks && !checkout
        ? await options.selectWorkspace?.(consumerId, input.workspace)
        : undefined;
    if (input.workspace && !workspace && !disks && !checkout)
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
    const environment: EnvironmentAcquireRequest["environment"] | undefined = system
        ? { mode: "image", versionId: system.imageVersionId } : requestedEnvironment;
    if (!environment)
    {
        throw new ApplicationError("environment_unsupported");
    }
    const [choices, networkProfileId]: [readonly EnvironmentChoice[] | undefined, string | undefined] = await Promise.all([
        facts.environmentChoices?.({
            consumerId,
            environment,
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

    let waiting: RankedSelection | undefined;
    let ready: RankedSelection | undefined;
    let unsupported: Selected | undefined;
    const assessedRequests: Set<string> = new Set<string>();
    let limit: AdmissionLimitError | undefined;
    for (const choice of choices)
    {
        if (!disks && !checkout && ready && !choice.cached)
        {
            break;
        }
        if ((required && choice.kind === "vm" && choice.os !== "linux" &&
            (choice.os !== "macos" || !required.macosGuestNodeIds?.length)) ||
            (system && (choice.versionId !== system.imageVersionId || choice.kind !== system.kind || choice.os !== system.os)))
        {
            continue;
        }
        const request: ExactAcquireRequest | undefined = exactRequest(input, choice, networkProfileId, eligibleNodes, system?.architecture);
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
            prepared = await prepareAdmission(consumerId, request, facts, options, choice, choice.kind === "container" || required || input.projectServices ? managed : undefined, workspace, disks, input);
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
        if (!disks && !checkout && candidates.some(({ decision, imageCached }: AdmissionCandidate) => imageCached && decision.reasonCodes.length === 0))
        {
            return { prepared, candidates };
        }
        const available: AdmissionCandidate | undefined = candidates.find(({ decision }: AdmissionCandidate): boolean => decision.reasonCodes.length === 0);
        if (available && (!ready || compareEnvironmentPlacement(available.decision, ready.best.decision) < 0))
        {
            ready = { prepared, candidates, best: available };
        }
        const compatible: AdmissionCandidate | undefined = candidates.find(({ decision }: AdmissionCandidate): boolean => decision.environmentMatches);
        if (compatible && (!waiting || compareEnvironmentPlacement(compatible.decision, waiting.best.decision) < 0))
        {
            waiting = { prepared, candidates, best: compatible };
        }
        if ((disks || checkout) && !compatible)
        {
            unsupported ??= { prepared, candidates };
        }
    }
    const selected: Selected | undefined = ready ?? waiting ?? unsupported;
    if (selected)
    {
        return selected;
    }
    throw limit ?? new ApplicationError("environment_unsupported");
}

/**
 * Confirms that the Storage resolution names the original saved selection exactly.
 * @param checkout - Validated checkout or composition from the original request.
 * @param disks - Storage's authorized, immutable resolution.
 * @returns Whether the returned version and logical slots match the original selection.
 */
function matchesSavedCheckout(checkout: unknown, disks: EnvironmentDisks): boolean
{
    if (!checkout || typeof checkout !== "object" || !("mode" in checkout))
    {
        return false;
    }
    if (checkout.mode === "checkout")
    {
        return "checkoutId" in checkout && checkout.checkoutId === disks.checkoutId;
    }
    if (checkout.mode !== "compose" || !("systemVersionId" in checkout) || checkout.systemVersionId !== disks.system.versionId ||
        !("workspaces" in checkout) || !Array.isArray(checkout.workspaces) || checkout.workspaces.length !== disks.workspaces.length)
    {
        return false;
    }
    const remaining: Map<string, string> = new Map<string, string>(disks.workspaces.map(
        ({ slotId, versionId }: EnvironmentDisks["workspaces"][number]): [string, string] => [slotId, versionId],
    ));
    return checkout.workspaces.every((slot: unknown): boolean => !!slot && typeof slot === "object" &&
        "slotId" in slot && typeof slot.slotId === "string" && "versionId" in slot && typeof slot.versionId === "string" &&
        remaining.get(slot.slotId) === slot.versionId && remaining.delete(slot.slotId));
}

/**
 * Maps one published artifact's requirements into provisioning quantities.
 * @param input - Optional preferences from the applicant.
 * @param choice - Published artifact and its minimum requirements.
 * @param networkProfileId - Authorized network selection.
 * @param eligibleNodes - Nodes eligible for the selected workspace or network.
 * @param architecture - Exact architecture of the selected system version.
 * @returns An exact candidate, when its startup configuration is attainable.
 */
function exactRequest(
    input: EnvironmentApplication,
    choice: EnvironmentChoice,
    networkProfileId: string,
    eligibleNodes?: readonly string[],
    architecture?: EnvironmentDisks["system"]["architecture"],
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
        ...(architecture ? { allowedArchitectures: [architecture] } : {}),
        ...(eligibleNodes ? { allowedNodeIds: eligibleNodes } : input.placement ? { allowedNodeIds: [input.placement.engineId] } : {}),
        resources: {
            cpuMillis: cpu,
            memoryMiB: memory,
            scratchMiB: scratch,
            ...(!vm && highestCpu !== undefined ? { cpuLimitMillis: highestCpu } : {}),
            ...(!vm && highestMemory !== undefined ? { memoryLimitMiB: highestMemory } : {}),
            ...(highestScratch === undefined ? {} : { scratchEnforcement: "required" }),
            ...(input.toolDisk ? { toolDisk: input.toolDisk } : {}),
            ...(request && "accelerators" in request ? { accelerators: request.accelerators } : {}),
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
