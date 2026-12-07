import {
    containerGroupInventorySchema,
    memberDetailsSchema,
    type ContainerGroup,
    type ContainerGroupInventory,
    type ContainerMemberName,
} from "@hitchlet/contracts/internal";

/** Resource identity and optional certified details from the allocation. */
interface GroupObject
{
    /** Native resource identifier. */
    readonly id: string;
    /** Native resource kind. */
    readonly kind: string;
    /** Ownership relationship to the allocation. */
    readonly ownership: string;
    /** Provider details to validate against the member recipe. */
    readonly details?: unknown;
}

/** Public projection of one certified group member. */
type GroupMember = ContainerGroupInventory["members"][number];

/** Validated member metadata supplied by the execution provider. */
type MemberDetails = ReturnType<typeof memberDetailsSchema.parse>;

/** Certified storage binding in the public member projection. */
type MountBinding = GroupMember["mountBindings"][number];

/**
 * Projects certified group members using only the approved public inventory fields.
 * @param group - Immutable recipe for an optional container group.
 * @param primaryDigest - Expected image digest of the workload member.
 * @param objects - Resource observations for this allocation.
 * @returns Certified inventory for the group, when a group was requested.
 */
export function groupInventory(
    group: ContainerGroup | undefined,
    primaryDigest: unknown,
    objects: readonly GroupObject[],
): ContainerGroupInventory | undefined
{
    if (!group)
    {
        return undefined;
    }

    const names: readonly ContainerMemberName[] = ["workload", "gateway"];
    const members: GroupMember[] = names.map(certifiedMember.bind(undefined, group, primaryDigest, objects));
    return containerGroupInventorySchema.parse({ members, links: group.links });
}

/**
 * Verifies a member's image, volume, mount scope and resource share.
 * @param group - Immutable recipe for the container group.
 * @param primaryDigest - Expected image digest of the workload member.
 * @param objects - Resource observations for this allocation.
 * @param name - Role being certified.
 * @returns Certified member details suitable for the public inventory.
 */
function certifiedMember(
    group: ContainerGroup,
    primaryDigest: unknown,
    objects: readonly GroupObject[],
    name: ContainerMemberName,
): GroupMember
{
    const containers: GroupObject[] = objects.filter(isMemberObject.bind(undefined, name, "container"));
    const volumes: GroupObject[] = objects.filter(isMemberObject.bind(undefined, name, "volume"));
    if (containers.length !== 1 || volumes.length !== 1)
    {
        throw new Error("Certified group role inventory is incomplete");
    }

    const container: GroupObject = containers[0]!;
    const volume: GroupObject = volumes[0]!;
    const detail: MemberDetails = memberDetailsSchema.parse(container.details);
    const state: MemberDetails = memberDetailsSchema.parse(volume.details);
    const digest: unknown = name === "gateway" ? group.gateway.digest : primaryDigest;
    const target: string = name === "gateway" ? group.gateway.stateMountPath : "/workspace";
    if (
        detail.artifactDigest !== digest ||
        !detail.ipv4 ||
        !detail.resources ||
        state.target !== target
    )
    {
        throw new Error("Certified group member image or state volume differs from its recipe");
    }

    const mountBindings: MountBinding[] = detail.mountBindings ?? [];
    if (
        name === "gateway" &&
        (mountBindings.length !== group.gateway.mountPaths.length ||
            mountBindings.some(
                (mount: MountBinding): boolean =>
                    mount.mode !== "read_only" || !group.gateway.mountPaths.includes(mount.target),
            ))
    )
    {
        throw new Error("Certified gateway storage reference differs from its recipe");
    }
    if (
        name === "workload" &&
        mountBindings.some((mount: MountBinding): boolean => group.gateway.mountPaths.includes(mount.target))
    )
    {
        throw new Error("Gateway-only reference leaked into workload membership");
    }
    if (
        name === "gateway" &&
        (detail.resources.cpuMillis !== group.gateway.resources.cpuMillis ||
            detail.resources.memoryMiB !== group.gateway.resources.memoryMiB ||
            detail.resources.scratchMiB !== group.gateway.resources.scratchMiB)
    )
    {
        throw new Error("Certified gateway resource share differs from its recipe");
    }

    return {
        name,
        containerId: container.id,
        artifactDigest: String(digest),
        ipv4: detail.ipv4,
        resources: detail.resources,
        ...(name === "gateway" && group.gateway.imageVersionId
            ? {
                imageVersionId: group.gateway.imageVersionId,
                imageArtifactId: group.gateway.imageArtifactId!,
            }
            : {}),
        stateVolume: { id: volume.id, target, ownership: "owned" },
        mountBindings,
    };
}

/**
 * Selects an owned resource that belongs to a particular group member.
 * @param name - Expected group member role.
 * @param kind - Expected native kind.
 * @param object - Resource observation to match.
 * @returns Whether the resource belongs to the member and kind.
 */
function isMemberObject(name: ContainerMemberName, kind: string, object: GroupObject): boolean
{
    return object.ownership === "owned" &&
        object.kind === kind &&
        memberDetailsSchema.safeParse(object.details).data?.memberName === name;
}
