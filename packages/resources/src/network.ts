import { isIP } from "node:net";
import type { ExactAcquireRequest, ResourceKind } from "@hitchlet/contracts";
import type { NetworkAdmission } from "@hitchlet/contracts/ticket-admission";
import { designatedExitPolicySchema, supportsDockerEndpoint, networkDestinationSchema, networkExitSchema, tartProjectGrantSchema, type TartProjectNetwork, type NetworkDestination } from "@hitchlet/contracts/internal";

/**
 * Verifies the isolation and address constraints of a network profile before persistence.
 * @param value - Candidate network profile policy.
 * @throws RangeError when the policy cannot be enforced as declared.
 */
export function validateNetworkProfile(value: unknown): void
{
    if (!value || typeof value !== "object" || Array.isArray(value))
    {
        throw new RangeError("Network profile must be a structured policy");
    }
    const profile: Record<string, unknown> = value as Record<string, unknown>;
    const egress: unknown = profile.allowedEgress;
    const ingress: unknown = profile.allowedIngressSourceCidrs;
    if (!Array.isArray(egress) || !Array.isArray(ingress) ||
        !new Set<string>(["disabled", "verified_equivalent"]).has(String(profile.ipv6)))
    {
        throw new RangeError("Network profile must declare allowed egress, ingress sources, and IPv6 policy");
    }
    if (profile.exit !== undefined && !designatedExitPolicySchema.safeParse(profile).success)
    {
        throw new RangeError("Invalid designated Docker exit profile");
    }
    if (profile.dockerMode !== undefined && profile.dockerMode !== "bridge" && profile.dockerMode !== "filtered")
    {
        throw new RangeError("Invalid Docker network mode");
    }
    if (profile.dockerMode === "bridge" && (egress.length || ingress.length || profile.ipv6 !== "disabled"))
    {
        throw new RangeError("Docker bridge mode does not declare fine-grained ingress/egress rules");
    }
    for (const entry of egress)
    {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
        {
            throw new RangeError("Invalid network egress rule");
        }
        const rule: Record<string, unknown> = entry as Record<string, unknown>;
        if (!isFixedCidr(rule.cidr) || !networkDestinationSchema.safeParse(rule).success)
        {
            throw new RangeError("Invalid network egress rule");
        }
    }
    if (ingress.some(isInvalidCidr))
    {
        throw new RangeError("Ingress sources must use fixed CIDRs");
    }
}

/**
 * Checks whether a policy entry fails the fixed CIDR grammar.
 * @param candidate - Candidate ingress address range.
 * @returns True if the address range cannot be used as a fixed CIDR.
 */
function isInvalidCidr(candidate: unknown): boolean
{
    return !isFixedCidr(candidate);
}

/**
 * Checks the address family and prefix range of a fixed CIDR.
 * @param candidate - Candidate address range.
 * @returns True for valid IPv4 or IPv6 network notation.
 */
function isFixedCidr(candidate: unknown): boolean
{
    if (typeof candidate !== "string")
    {
        return false;
    }
    const [address, prefix, extra]: string[] = candidate.split("/");
    const family: number = isIP(address ?? "");
    return family > 0 && prefix !== undefined && extra === undefined &&
        /^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * Describes business capabilities of one authorized profile without exposing its policy.
 * @param value - Network policy at the current revision.
 * @returns Profile compatibility before applying node and installation scope.
 */
export function projectProfile(value: unknown): Readonly<Record<"services" | "linuxVm" | "macosVm" | "macosServices" | "designatedExit", boolean>>
{
    const policy: Record<string, unknown> = record(value, "Invalid network policy");
    const designatedExit: boolean = policy.exit !== undefined;
    const guest: boolean = !designatedExit && (policy.tartMode ?? "trusted_nat") === "trusted_nat" &&
        !parseEgress(policy.allowedEgress, "Invalid network allowed egress list").some(isHostDestination);
    return {
        services: policy.dockerMode !== "bridge" && supportsDockerEndpoint({
            group: false, isolated: true, designatedExit, accessProtocol: "none", startupTools: false,
            ipv6: policy.ipv6, allowedEgress: policy.allowedEgress,
        }),
        linuxVm: guest,
        macosVm: guest,
        macosServices: guest && policy.ipv6 === "disabled" && Array.isArray(policy.allowedEgress) && !policy.allowedEgress.length,
        designatedExit,
    };
}

/**
 * Checks the platform that can run a project guest on a configured host.
 * @param provider - Native provider family.
 * @param architecture - Host or published artifact architecture.
 * @param tart - Whether the host has the Tart guest channel.
 * @param hyperv - Whether the host has the Hyper-V guest channel.
 * @returns True for an authorized, compatible family.
 */
export function supportsGuestProject(provider: string, architecture: string, tart: boolean, hyperv: boolean): boolean
{
    return (provider === "tart" && architecture === "arm64" && tart) ||
        (provider === "hyperv" && architecture === "amd64" && hyperv);
}

/**
 * Resolves the same transport that the network adapter and native workload can deliver.
 * @param plan - Authorized network and node capabilities.
 * @param nodeId - Candidate container host.
 * @param request - Workload recipe, including explicit service declarations.
 * @param policy - Selected network profile revision.
 * @param group - Whether the workload includes a companion container.
 * @returns Transport when the complete combination is usable on this node.
 */
export function dockerProjectTransport(
    plan: NetworkAdmission,
    nodeId: string,
    request: ExactAcquireRequest,
    policy: Record<string, unknown>,
    group: boolean,
): "route" | "endpoint" | undefined
{
    const docker: NetworkAdmission["docker"] = plan.docker;
    if (!plan.nodeIds.includes(nodeId) || (docker && !docker.routeNodeIds.includes(nodeId)))
    {
        return undefined;
    }
    const required: boolean = !!request.projectServices || policy.exit !== undefined;
    const endpoint: boolean = docker ? docker.endpointNodeIds.includes(nodeId) : required;
    if (policy.dockerMode === "bridge" || docker?.transport === "route" || !endpoint)
    {
        return required || docker?.transport === "endpoint" ? undefined : "route";
    }
    const isolated: boolean = docker ? docker.isolatedNodeIds.includes(nodeId) : required;
    if ((request.projectServices && !isolated) || (request.guestOs && request.guestOs !== "linux"))
    {
        return undefined;
    }
    return supportsDockerEndpoint({
        isolated, group, designatedExit: policy.exit !== undefined,
        accessProtocol: request.access?.protocol, startupTools: !!request.startupTools?.length,
        ipv6: policy.ipv6, allowedEgress: policy.allowedEgress,
    }) ? "endpoint" : undefined;
}

/** Network policy for a management destination. */
export type NetworkDenyRule =
    | Readonly<{
        /** Protected address range. */
        cidr: string;
        /** Covers every protocol. */
        protocol: "any";
        /** All ports are protected for the unrestricted protocol selector. */
        ports: "any";
    }>
    | Readonly<{
        /** Protected address range. */
        cidr: string;
        /** Protected transport protocol. */
        protocol: "tcp" | "udp";
        /** Specific protected ports or all ports for the protocol. */
        ports: "any" | readonly number[];
    }>;

/**
 * Validates the fixed CIDRs in a proposed platform deny revision.
 * @param rules - Structured rules for the next platform revision.
 * @throws RangeError for an invalid fixed CIDR.
 */
export function validateManagementDenyRules(rules: readonly NetworkDenyRule[]): void
{
    if (rules.some((rule: NetworkDenyRule): boolean => !isFixedCidr(rule.cidr)))
    {
        throw new RangeError("Invalid management CIDR");
    }
}

/**
 * Classifies whether a validated platform deny proposal retains every existing rule.
 * @param previous - Rules from the current immutable platform revision.
 * @param proposed - Validated rules for the next platform revision.
 * @returns Whether the proposed revision preserves every previous denial.
 */
export function managementDenyTightens(previous: readonly NetworkDenyRule[], proposed: readonly NetworkDenyRule[]): boolean
{
    const additions: ReadonlySet<string> = new Set<string>(proposed.map(denyRuleIdentity));
    return previous.every((rule: NetworkDenyRule): boolean => additions.has(denyRuleIdentity(rule)));
}

/**
 * Identifies a rule by fields and preserves the order of enumerated ports.
 * @param rule - Structured management deny rule.
 * @returns Stable identity independent of JSON object key order.
 */
function denyRuleIdentity(rule: NetworkDenyRule): string
{
    return JSON.stringify([rule.cidr, rule.protocol, rule.ports]);
}

/** Network binding carried in the environment plan. */
export interface ProvisionNetwork
{
    /** Identity of the grant used to build this network plan. */
    readonly grantId: string;
    /** Network policy revision authorized for the environment. */
    readonly revisionId: string;
    /** Platform baseline pinned when the request was accepted. */
    readonly frozenPlatformDenyRevisionId: string;
    /** Platform baseline used for current enforcement. */
    readonly platformDenyRevisionId: string;
    /** Isolation mode selected for the environment. */
    readonly mode: "isolated_bridge" | "isolated_vm" | "trusted_nat";
    /** IPv6 behavior enforced for this binding. */
    readonly ipv6: "disabled" | "verified_equivalent" | "not_enforced";
    /** Business name of the exit required by this workspace, if any. */
    readonly exit?: string;
    /** Original project and permitted placement scope for an isolated Tart guest. */
    readonly tartProject?: TartProjectNetwork;
    /** Authorized outbound destinations. */
    readonly allowedEgress: readonly NetworkDestination[];
    /** Authorized source ranges for inbound access. */
    readonly allowedIngressSourceCidrs: readonly string[];
    /** Rules protecting management destinations. */
    readonly managementDenyRules: readonly NetworkDenyRule[];
    /** Mechanism that applies the chosen network policy. */
    readonly enforcement: "docker_bridge" | "docker_iptables" | "tart_agent" | "tart_nat" | "hyperv_nat";
    /** Whether this binding requires observation of runtime enforcement. */
    readonly verificationRequired: boolean;
}

/** Native network attachment capabilities declared by a registered execution adapter. */
export interface ProvisionNetworkAttachment
{
    /** Native implementations of isolated container networking. */
    readonly isolatedBridge?: readonly ("docker_bridge" | "docker_iptables")[];
    /** Native implementation of isolated VM networking. */
    readonly isolatedVm?: "tart_agent";
    /** Native implementation of the same authorized trusted NAT policy, if supported. */
    readonly trustedNat?: "tart_nat" | "hyperv_nat";
    /** Whether the adapter can attach a guest to its authorized project. */
    readonly guestProject: boolean;
    /** Whether the adapter supports the native isolated project attachment. */
    readonly isolatedProject: boolean;
}

/**
 * Resolves authorized network facts through the selected adapter's own capability.
 * @param network - Original network grant, not a source of provider identity.
 * @param attachment - Native attachment declared by the registered adapter.
 * @returns The validated provider plan; no other adapter's mechanism can be selected.
 */
export function resolveProvisionNetwork(
    network: Readonly<Record<string, unknown>>,
    attachment: ProvisionNetworkAttachment,
): ProvisionNetwork
{
    const frozen: ProvisionNetwork = decodeProvisionNetwork(network);
    if (frozen.mode === "trusted_nat")
    {
        if (!attachment.trustedNat)
        {
            throw new Error("Selected adapter cannot fulfill trusted NAT");
        }
        return { ...frozen, enforcement: attachment.trustedNat };
    }
    const supported: boolean = frozen.mode === "isolated_bridge"
        ? attachment.isolatedBridge?.some((mode: "docker_bridge" | "docker_iptables"): boolean => mode === frozen.enforcement) === true
        : attachment.isolatedVm === frozen.enforcement;
    if (!supported || (frozen.tartProject && !attachment.isolatedProject))
    {
        throw new Error("Selected adapter cannot fulfill the frozen network grant");
    }
    return frozen;
}

/** Network policy and platform baseline selected by the acquisition workflow. */
export interface NetworkGrantInput
{
    /** Environment kind selected for acquisition. */
    readonly kind: ResourceKind;
    /** Authorized network profile revision. */
    readonly networkRevisionId: string;
    /** Decoded policy from the selected profile revision. */
    readonly policy: unknown;
    /** Project membership granted to this caller, independent of the selected Profile. */
    readonly managedNetwork?: NetworkAdmission;
    /** Current platform network deny revision. */
    readonly denyRevisionId: string;
    /** Decoded management destination rules from the selected deny revision. */
    readonly denyRules: unknown;
    /**
     * Supplies a fresh grant identity.
     * @returns Identifier to persist with the selected network authorization.
     */
    readonly nextGrantId: () => string;
}

/** Frozen network grant persisted with a resource selection. */
export type FrozenNetworkGrant = Readonly<{
    /** Source of the authorization used by the provision operation. */
    grantId: string;
    /** Authorized revision of the selected network profile. */
    networkProfileRevisionId: string;
    /** Platform baseline selected with the grant. */
    platformDenyRevisionId: string;
    /** Isolation behavior accepted for the environment. */
    mode: ProvisionNetwork["mode"];
    /** Business exit selected through the authorized profile revision. */
    exit?: string;
    /** Non-secret project identity and authorized exit frozen at selection. */
    tartProject?: TartProjectNetwork;
    /** Destinations allowed by the selected policy. */
    allowedEgress: readonly NetworkDestination[];
    /** CIDRs that may reach the environment. */
    allowedIngressSourceCidrs: readonly string[];
    /** Frozen rules that protect management endpoints. */
    managementDenyRules: readonly Record<string, unknown>[];
    /** IPv6 behavior of the selected policy. */
    ipv6: ProvisionNetwork["ipv6"];
    /** Mechanism selected before choosing an execution runtime. */
    enforcement: ProvisionNetwork["enforcement"];
    /** Whether runtime enforcement must be observed. */
    verificationRequired: boolean;
}>;

/** A network destination is incompatible with the requested environment kind. */
export class UnsupportedNetworkDestinationError extends Error
{
    /**
     * Creates the error for an unsupported destination.
     */
    public constructor()
    {
        super("environment_unsupported");
        this.name = "UnsupportedNetworkDestinationError";
    }
}

/**
 * Freezes the authorized network revision and its applicable policy for this environment kind.
 * @param input - Revision data selected by the authorized acquisition workflow.
 * @returns The exact network grant stored with the request selection.
 * @remarks Provider selection can refine the enforcement mechanism during provisioning.
 */
export function freezeNetworkGrant(input: NetworkGrantInput): FrozenNetworkGrant
{
    const networkPolicy: Record<string, unknown> = record(input.policy, "Expected a JSON object");
    const project: NetworkAdmission | undefined = input.kind === "vm" && networkPolicy.tartMode === "isolated"
        ? input.managedNetwork : undefined;
    const designated: ReturnType<typeof designatedExitPolicySchema.safeParse> | undefined =
        project || networkPolicy.exit === undefined ? undefined : designatedExitPolicySchema.safeParse(networkPolicy);
    if (designated && (input.kind !== "container" || !designated.success))
    {
        throw new UnsupportedNetworkDestinationError();
    }
    if (input.kind === "vm" && networkPolicy.tartMode !== undefined &&
        networkPolicy.tartMode !== "trusted_nat" && networkPolicy.tartMode !== "isolated")
    {
        throw new RangeError("Invalid Tart network mode");
    }
    const trustedNat: boolean = input.kind === "vm" && networkPolicy.tartMode !== "isolated";
    const dockerBridge: boolean = input.kind === "container" && networkPolicy.dockerMode === "bridge";
    const unfiltered: boolean = trustedNat || dockerBridge;
    const declaredEgress: readonly NetworkDestination[] = parseEgress(networkPolicy.allowedEgress, "Invalid network allowed egress list");
    if (input.kind === "vm" && declaredEgress.some(isHostDestination))
    {
        throw new UnsupportedNetworkDestinationError();
    }
    const allowedIngressSourceCidrs: readonly string[] = unfiltered
        ? []
        : readStringList(networkPolicy.allowedIngressSourceCidrs, "Invalid network allowed ingress source CIDRs", false);
    if (networkPolicy.ipv6 !== "disabled" && networkPolicy.ipv6 !== "verified_equivalent")
    {
        throw new Error("Invalid network IPv6 policy");
    }
    const grant: FrozenNetworkGrant = {
        grantId: input.nextGrantId(),
        ...(designated?.success ? { exit: designated.data.exit } : {}),
        networkProfileRevisionId: input.networkRevisionId,
        platformDenyRevisionId: input.denyRevisionId,
        mode: trustedNat ? "trusted_nat" : input.kind === "vm" ? "isolated_vm" : "isolated_bridge",
        allowedEgress: unfiltered ? [] : declaredEgress,
        allowedIngressSourceCidrs,
        managementDenyRules: unfiltered ? [] : validateProfileDenyRules(input.denyRules),
        ipv6: trustedNat ? "not_enforced" : networkPolicy.ipv6,
        enforcement: dockerBridge ? "docker_bridge" : trustedNat ? "tart_nat" : input.kind === "vm" ? "tart_agent" : "docker_iptables",
        verificationRequired: !unfiltered,
    };
    if (!project)
    {
        return grant;
    }
    return freezeTartProject(grant, project, networkPolicy.exit);
}

/**
 * Intersects the caller's project, Linux guest and optional exit authority.
 * @param grant - Exact isolated native profile revision.
 * @param project - Existing membership admission from the network service.
 * @param requested - Business exit alias on the authorized profile, if present.
 * @returns The original grant with its non-secret project binding.
 */
function freezeTartProject(grant: FrozenNetworkGrant, project: NetworkAdmission, requested: unknown): FrozenNetworkGrant
{
    const exit: string | undefined = requested === undefined ? undefined : networkExitSchema.parse(requested);
    const selected: NonNullable<NetworkAdmission["exits"]>[string] | undefined =
        exit && project.exits && Object.hasOwn(project.exits, exit) ? project.exits[exit] : undefined;
    if ((exit && !selected) || (project.create && project.create.lifetime !== "while_in_use"))
    {
        throw new UnsupportedNetworkDestinationError();
    }
    const nodeIds: string[] = project.nodeIds.filter((id: string): boolean =>
        !!project.guestNodeIds?.includes(id) && (!selected || selected.nodeIds.includes(id)));
    const bound: ReturnType<typeof tartProjectGrantSchema.safeParse> = tartProjectGrantSchema.safeParse({
        ...grant,
        exit,
        tartProject: {
            networkId: project.networkId,
            access: project.access,
            nodeIds,
            ...(selected ? { exit: { name: exit, fingerprint: selected.fingerprint } } : {}),
        },
    });
    if (!bound.success)
    {
        throw new UnsupportedNetworkDestinationError();
    }
    return { ...grant, ...(exit ? { exit } : {}), tartProject: bound.data.tartProject };
}

/** Network revision and current platform baseline for a managed Hyper-V parent. */
export interface HyperVUbuntuNetworkFacts
{
    /** Identity of the prefrozen authorization. */
    readonly grantId: string;
    /** Selected profile revision. */
    readonly networkRevisionId: string;
    /** Current platform deny revision. */
    readonly denyRevisionId: string;
    /** Decoded profile policy. */
    readonly policy: unknown;
}

/**
 * Freezes the managed Hyper-V parent's Default Switch network grant.
 * @param facts - Profile and platform revision observed at placement.
 * @returns The grant when this policy can be fulfilled by Hyper-V NAT.
 */
export function freezeHyperVUbuntuNetworkGrant(facts: HyperVUbuntuNetworkFacts): FrozenNetworkGrant | undefined
{
    const policy: Record<string, unknown> = record(facts.policy, "Invalid Hyper-V network profile");
    if (
        policy.exit !== undefined ||
        (policy.tartMode ?? "trusted_nat") !== "trusted_nat" ||
        (policy.ipv6 ?? "disabled") !== "disabled" ||
        !isEmptyPolicyList(policy.allowedEgress) ||
        !isEmptyPolicyList(policy.allowedIngressSourceCidrs)
    )
    {
        return undefined;
    }
    return {
        grantId: facts.grantId,
        networkProfileRevisionId: facts.networkRevisionId,
        platformDenyRevisionId: facts.denyRevisionId,
        mode: "trusted_nat",
        enforcement: "hyperv_nat",
        ipv6: "not_enforced",
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        managementDenyRules: [],
        verificationRequired: false,
    };
}

/**
 * Recognizes a missing or empty optional list in a profile.
 * @param value - Raw policy field from the selected profile.
 * @returns Whether the field requests no network rules.
 */
function isEmptyPolicyList(value: unknown): boolean
{
    return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

/**
 * Restores the frozen network grant with the enforcement selected for the actual runtime.
 * @param network - Network data from the accepted provision selection.
 * @param trustedNatEnforcement - Runtime override for an already authorized trusted NAT grant.
 * @returns The validated provider-facing network plan.
 */
export function decodeProvisionNetwork(network: Readonly<Record<string, unknown>>, trustedNatEnforcement?: "hyperv_nat"): ProvisionNetwork
{
    const grantId: string = requiredString(network.grantId);
    const revisionId: string = requiredString(network.networkProfileRevisionId);
    const denyRevisionId: string = requiredString(network.platformDenyRevisionId);
    const mode: unknown = network.mode;
    if (mode !== "isolated_bridge" && mode !== "isolated_vm" && mode !== "trusted_nat")
    {
        throw new Error("Persisted network mode is invalid");
    }
    const ipv6: unknown = network.ipv6;
    if (ipv6 !== "disabled" && ipv6 !== "verified_equivalent" && ipv6 !== "not_enforced")
    {
        throw new Error("Persisted IPv6 mode is invalid");
    }
    const allowedEgress: readonly NetworkDestination[] = parseEgress(network.allowedEgress, "Persisted egress rules are invalid");
    const allowedIngressSourceCidrs: readonly string[] = readStringList(network.allowedIngressSourceCidrs, "Persisted string list is invalid", true);
    const managementDenyRules: readonly NetworkDenyRule[] = decodeDenyRules(network.managementDenyRules);
    const frozenEnforcement: unknown = network.enforcement;
    const enforcement: unknown = mode === "trusted_nat" ? trustedNatEnforcement ?? frozenEnforcement : frozenEnforcement;
    if (enforcement !== "docker_bridge" && enforcement !== "docker_iptables" && enforcement !== "tart_agent" &&
        enforcement !== "tart_nat" && enforcement !== "hyperv_nat")
    {
        throw new Error("Persisted network enforcement is invalid");
    }
    const exit: string | undefined = network.exit === undefined ? undefined : networkExitSchema.parse(network.exit);
    const project: TartProjectNetwork | undefined = network.tartProject === undefined
        ? undefined : tartProjectGrantSchema.parse(network).tartProject;
    if (project && trustedNatEnforcement)
    {
        throw new Error("An isolated Tart project cannot use Hyper-V NAT");
    }
    if (!project && exit !== undefined && (trustedNatEnforcement || mode !== "isolated_bridge" || enforcement !== "docker_iptables" ||
        ipv6 !== "disabled" || allowedEgress.length || allowedIngressSourceCidrs.length))
    {
        throw new Error("Persisted designated exit is incompatible with the network grant");
    }
    const verificationRequired: boolean = checkVerification(
        network,
        allowedEgress.length + allowedIngressSourceCidrs.length + managementDenyRules.length,
    );
    return {
        grantId,
        revisionId,
        ...(exit !== undefined ? { exit } : {}),
        ...(project ? { tartProject: project } : {}),
        frozenPlatformDenyRevisionId: denyRevisionId,
        platformDenyRevisionId: denyRevisionId,
        mode,
        ipv6,
        allowedEgress,
        allowedIngressSourceCidrs,
        managementDenyRules,
        enforcement,
        verificationRequired,
    };
}

/**
 * Validates the consistency of the frozen network policy's verification mode.
 * @param network - Original grant before runtime enforcement refinement.
 * @param ruleCount - Count of all frozen ingress, egress and management rules.
 * @returns Whether this grant requires runtime network verification.
 */
function checkVerification(network: Readonly<Record<string, unknown>>, ruleCount: number): boolean
{
    if (network.enforcement === "docker_bridge")
    {
        if (network.mode !== "isolated_bridge" || network.verificationRequired !== false || network.ipv6 !== "disabled" || ruleCount !== 0)
        {
            throw new Error("Persisted Docker bridge contract is inconsistent");
        }
        return false;
    }
    if (network.mode === "trusted_nat")
    {
        if (!["tart_nat", "hyperv_nat"].includes(String(network.enforcement)) || network.verificationRequired !== false)
        {
            throw new Error("Persisted NAT mode is inconsistent");
        }
        return false;
    }
    if (network.verificationRequired !== true)
    {
        throw new Error("Persisted verification requirement is missing");
    }
    return true;
}

/**
 * Validates the platform deny snapshot while preserving its original rule objects.
 * @param value - Decoded platform deny rules.
 * @returns The rule objects to store in the frozen grant.
 */
function validateProfileDenyRules(value: unknown): Record<string, unknown>[]
{
    if (!Array.isArray(value))
    {
        throw new Error("Invalid management deny rules");
    }
    return value.map(readProfileDenyRule);
}

/**
 * Checks one rule in the selected platform deny revision.
 * @param item - Rule stored in the profile.
 * @returns The unchanged rule object to include in the frozen grant.
 */
function readProfileDenyRule(item: unknown): Record<string, unknown>
{
    const rule: Record<string, unknown> = record(item, "Expected a JSON object");
    if (typeof rule.cidr !== "string" || !rule.cidr || !["any", "tcp", "udp"].includes(String(rule.protocol)))
    {
        throw new Error("Invalid management deny rule");
    }
    if (rule.protocol === "any"
        ? rule.ports !== "any"
        : rule.ports !== "any" && (!Array.isArray(rule.ports) || rule.ports.length === 0 || !rule.ports.every(isPort)))
    {
        throw new Error("Invalid management deny rule ports");
    }
    return rule;
}

/**
 * Decodes the provider-facing deny rules from an already frozen grant.
 * @param value - Management rules from the stored grant.
 * @returns The normalized rule list in the provider plan.
 */
function decodeDenyRules(value: unknown): NetworkDenyRule[]
{
    if (!Array.isArray(value))
    {
        throw new Error("Persisted deny rules are invalid");
    }
    return value.map(decodeDenyRule);
}

/**
 * Checks and normalizes a saved management destination rule.
 * @param item - A rule in the saved network grant.
 * @returns Only the fields used by the provider's rule contract.
 */
function decodeDenyRule(item: unknown): NetworkDenyRule
{
    const rule: Record<string, unknown> = record(item, `Invalid persisted object (${typeof item})`);
    if (typeof rule.cidr !== "string" || rule.cidr.length === 0)
    {
        throw new Error("Persisted deny CIDR is invalid");
    }
    if (rule.protocol === "any" && rule.ports === "any")
    {
        return { cidr: rule.cidr, protocol: "any", ports: "any" };
    }
    if ((rule.protocol !== "tcp" && rule.protocol !== "udp") ||
        (rule.ports !== "any" && (!Array.isArray(rule.ports) || !rule.ports.every(isPort))))
    {
        throw new Error("Persisted deny rule is invalid");
    }
    return { cidr: rule.cidr, protocol: rule.protocol, ports: rule.ports };
}

/**
 * Parses shared network destination records in their existing order.
 * @param value - Network policy's egress rules.
 * @param error - Existing diagnostic for a non-list value.
 * @returns Validated destination records.
 */
function parseEgress(value: unknown, error: string): NetworkDestination[]
{
    if (!Array.isArray(value))
    {
        throw new Error(error);
    }
    return value.map(parseDestination);
}

/**
 * Parses one egress rule using the shared destination schema.
 * @param value - Destination from the profile or frozen grant.
 * @returns The validated destination record.
 */
function parseDestination(value: unknown): NetworkDestination
{
    return networkDestinationSchema.parse(value);
}

/**
 * Determines whether an egress rule directly names its host.
 * @param rule - Parsed egress destination.
 * @returns Whether the destination is host-scoped.
 */
function isHostDestination(rule: NetworkDestination): boolean
{
    return rule.destinationScope === "host";
}

/**
 * Checks that a value is a port accepted by the network contract.
 * @param value - Port reported by the rule.
 * @returns Whether the value is an integer port in the valid range.
 */
function isPort(value: unknown): value is number
{
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * Validates the object shape of a network record.
 * @param value - Decoded JSON value.
 * @param error - Existing diagnostic for an invalid object.
 * @returns The validated object.
 */
function record(value: unknown, error: string): Record<string, unknown>
{
    if (typeof value !== "object" || value === null || Array.isArray(value))
    {
        throw new Error(error);
    }
    return value as Record<string, unknown>;
}

/**
 * Reads a required identifier from a stored network grant.
 * @param value - Frozen grant field.
 * @returns The nonempty identifier.
 */
function requiredString(value: unknown): string
{
    if (typeof value !== "string" || value.length === 0)
    {
        throw new Error("Persisted string field is missing");
    }
    return value;
}

/**
 * Reads the ordered list of CIDR strings as persisted.
 * @param value - Ingress source list from the profile or its grant.
 * @param error - Existing diagnostic for a malformed list.
 * @param allowEmptyEntry - Whether this call is replaying a stored grant that already passed profile validation.
 * @returns The existing list of string entries.
 */
function readStringList(value: unknown, error: string, allowEmptyEntry: boolean): string[]
{
    if (!Array.isArray(value) || !value.every(allowEmptyEntry ? isString : isNonemptyString))
    {
        throw new Error(error);
    }
    return value;
}

/**
 * Checks a string in a persisted ingress list.
 * @param value - Entry in the ingress list.
 * @returns Whether the persisted entry is a string.
 */
function isString(value: unknown): value is string
{
    return typeof value === "string";
}

/**
 * Checks a nonempty entry in a network profile's ingress list.
 * @param value - Entry in the ingress list.
 * @returns Whether the profile entry is a nonempty string.
 */
function isNonemptyString(value: unknown): value is string
{
    return typeof value === "string" && value.length > 0;
}
