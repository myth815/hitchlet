import type { HitchletClient } from "@hitchlet/sdk";

/** Registered machines and their runtime dependencies from Inventory. */
export type TopologyMachine = Awaited<
  ReturnType<HitchletClient["admin"]["machines"]>
>[number];

/** An Inventory dependency projected under a machine. */
export type TreeEntry = TopologyMachine["dependencyTree"][number];

export type HostRetirement = Awaited<
  ReturnType<HitchletClient["admin"]["inventory"]["hostRetirements"]>
>[number];

/** Native CPU architectures reported by the inventory. */
export type NativeArchitecture = Extract<
  NonNullable<TreeEntry["runtime"]>,
  { kind: "os" }
>["architecture"];

/** Cloud inventory that is visible to the current administrator. */
export type CloudTopologyInventory = Awaited<
  ReturnType<HitchletClient["admin"]["inventory"]["cloudAccounts"]>
>;

/** The virtual branches shown above registered machines. */
type BranchKind =
  | "installation"
  | "public-cloud"
  | "private-cloud"
  | "cloud-account"
  | "retired-hosts"
  | "retired-host";

/** A virtual branch has navigation identity and no capacity of its own. */
type BranchEntry = Pick<TreeEntry, "id" | "key" | "name" | "parentKey"> & {
  readonly kind: BranchKind;
};

/** An Inventory dependency, a virtual machine, or a topology branch. */
export type TopologyEntry = (
  | TreeEntry
  | BranchEntry
  | (Omit<TreeEntry, "kind"> & { readonly kind: "cloud-vm" })
) & { readonly nativeArchitecture?: NativeArchitecture };

interface ResourceTopology {
  readonly entries: readonly TopologyEntry[];
  readonly returnedKeys: ReadonlySet<string>;
}

export const hitchletRootKey = "hitchlet";
export const publicCloudKey = "public-cloud";
export const privateCloudKey = "private-cloud";

export const installationRoot: TopologyEntry = {
  kind: "installation",
  key: hitchletRootKey,
  id: hitchletRootKey,
  parentKey: null,
  name: "Hitchlet",
};

const publicCloud: BranchEntry = {
  kind: "public-cloud",
  key: publicCloudKey,
  id: publicCloudKey,
  parentKey: hitchletRootKey,
  name: "公有云",
};

const privateCloud: BranchEntry = {
  kind: "private-cloud",
  key: privateCloudKey,
  id: privateCloudKey,
  parentKey: hitchletRootKey,
  name: "私有云",
};

/**
 * Resolves the recorded resource owner through a capacity pool.
 * @param item - The dependency row whose owner is being resolved.
 * @param resources - The authoritative inventory rows for this machine.
 * @returns The owning resource key, when inventory identifies it.
 */
function resourceOwnerKey(
  item: TreeEntry,
  resources: ReadonlyMap<string, TreeEntry>,
): string | null | undefined {
  const parent: TreeEntry | undefined = item.parentKey
    ? resources.get(item.parentKey)
    : undefined;
  return parent?.kind === "pool" ? parent.parentKey : parent?.key;
}

/** Checks the selected resource and its recorded parent chain for a VM allocation. */
export function isInVmTree(tree: readonly TreeEntry[], key: string): boolean {
  const entries = new Map(tree.map((entry) => [entry.key, entry]));
  const visited = new Set<string>();
  let entry = entries.get(key);
  while (entry && !visited.has(entry.key)) {
    if (entry.kind === "allocation" && entry.runtime?.kind === "os")
      return true;
    visited.add(entry.key);
    entry = entry.parentKey === null ? undefined : entries.get(entry.parentKey);
  }
  return false;
}

/**
 * Reads the native architecture of an OS, engine, or Docker allocation.
 * @param item - The inventory resource being displayed.
 * @param owner - The recorded parent resource after skipping capacity rows.
 * @param resources - The authoritative inventory rows for this machine.
 * @returns The native architecture when the supporting OS is known.
 * @remarks Docker allocations use the engine's native platform under the current provider contract.
 */
function resourceArchitecture(
  item: TreeEntry,
  owner: TreeEntry | undefined,
  resources: ReadonlyMap<string, TreeEntry>,
): NativeArchitecture | undefined {
  if (item.runtime?.kind === "os") return item.runtime.architecture;
  if (item.runtime) {
    return owner?.runtime?.kind === "os"
      ? owner.runtime.architecture
      : undefined;
  }
  if (item.kind !== "allocation" || owner?.runtime?.kind !== "docker-engine") {
    return undefined;
  }
  const hostKey = resourceOwnerKey(owner, resources);
  const host = hostKey ? resources.get(hostKey)?.runtime : undefined;
  return host?.kind === "os" ? host.architecture : undefined;
}

/**
 * Projects the live board, excluding returned branches and internal capacity rows.
 * @param machines - Inventory machine views with reported ownership.
 * @param cloud - Configured accounts and their provider capabilities.
 * @returns Active topology entries and returned keys used to resolve historical links.
 */
export function resourceTopology(
  machines: readonly Pick<
    TopologyMachine,
    "machineId" | "source" | "cloudAccountId" | "dependencyTree"
  >[],
  cloud: CloudTopologyInventory | null,
  retirements: readonly HostRetirement[] = [],
): ResourceTopology {
  const accountBranches = new Map<string, string>();
  const returnedKeys = new Set<string>();
  const entries: TopologyEntry[] = [
    installationRoot,
    publicCloud,
    privateCloud,
  ];
  const compute = new Set(
    cloud?.providers
      .filter((provider) => provider.resourceKind === "compute")
      .map((provider) => provider.id),
  );
  for (const account of cloud?.accounts ?? []) {
    const key = `cloud-account:${account.id}`;
    if (compute.has(account.provider)) accountBranches.set(account.id, key);
    entries.push({
      id: account.id,
      key,
      parentKey: publicCloudKey,
      kind: "cloud-account",
      name: account.name,
    });
  }

  const retiredIds = new Set(
    retirements
      .filter((host) => host.state === "retired")
      .map((host) => host.machineId),
  );
  for (const machine of machines) {
    if (retiredIds.has(machine.machineId)) continue;
    const parent =
      machine.source === "local"
        ? privateCloudKey
        : machine.cloudAccountId && accountBranches.get(machine.cloudAccountId);
    if (!parent) continue;

    const byKey = new Map(
      machine.dependencyTree.map((item) => [item.key, item]),
    );
    collectReturnedKeys(machine.dependencyTree, returnedKeys);
    const rootKey = `machine:${machine.machineId}`;
    for (const item of machine.dependencyTree) {
      if (item.kind === "pool" || returnedKeys.has(item.key)) continue;
      const kind =
        item.kind === "machine" && machine.source === "cloud"
          ? "cloud-vm"
          : item.kind;
      const ownerKey = resourceOwnerKey(item, byKey);
      const parentKey =
        ownerKey ??
        (item.key !== rootKey && byKey.has(rootKey) ? rootKey : parent);
      const owner = ownerKey ? byKey.get(ownerKey) : undefined;
      const nativeArchitecture = resourceArchitecture(item, owner, byKey);
      entries.push({
        ...item,
        kind,
        parentKey,
        ...(nativeArchitecture ? { nativeArchitecture } : {}),
      });
    }
  }
  if (retiredIds.size > 0) {
    entries.push({
      id: "retired-hosts",
      key: "retired-hosts",
      parentKey: privateCloudKey,
      kind: "retired-hosts",
      name: "已反注册设备",
    });
    for (const host of retirements) {
      if (!retiredIds.has(host.machineId)) continue;
      entries.push({
        id: host.machineId,
        key: `machine:${host.machineId}`,
        parentKey: "retired-hosts",
        kind: "retired-host",
        name: host.name,
      });
    }
  }
  return { entries, returnedKeys };
}

/**
 * Retires a completed branch, including children reached through capacity pools.
 * @param resources - The uncollapsed ownership tree from Inventory.
 * @param returnedKeys - Keys already recognized as historical.
 * @remarks Only confirmed return retires a branch. Powered-off and reclaiming nodes stay visible.
 */
function collectReturnedKeys(
  resources: readonly TreeEntry[],
  returnedKeys: Set<string>,
): void {
  const children = new Map<string, string[]>();
  const returned: string[] = [];
  for (const item of resources) {
    const phase = item.status?.phase;
    if (phase === "released" || phase === "owner_released") {
      returned.push(item.key);
    }
    if (item.parentKey) {
      const siblings = children.get(item.parentKey) ?? [];
      siblings.push(item.key);
      children.set(item.parentKey, siblings);
    }
  }
  for (const key of returned) {
    if (returnedKeys.has(key)) continue;
    returnedKeys.add(key);
    returned.push(...(children.get(key) ?? []));
  }
}
