import { createHash } from "node:crypto";
import {
  AcceptedAcquireRequestSchema,
  type AcceptedAcquireRequest,
  type AcquireRequest,
} from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  freezeNetworkGrant,
  UnsupportedNetworkDestinationError,
} from "@hitchlet/resources/network";
import {
  freezeStorageGrant,
  frozenStorageBindings,
  type StorageGrantSelection,
} from "@hitchlet/resources/storage";
import {
  normalizeAcquireRequest,
  NoMatchingEnvironmentError,
} from "@hitchlet/ticket-policy";

/** Authorized consumer policy facts read from the authoritative store. */
export interface ConsumerAdmissionFacts {
  readonly active: boolean;
  readonly authorization: unknown;
  readonly quota: unknown;
  readonly version: number;
}

/** Published image facts used to resolve and authorize the requested image. */
export interface ImageAdmissionFacts {
  readonly imageId: string;
  readonly status: string;
  readonly imageStatus: string;
  readonly ownerConsumerId: string | null;
}

/** Current network authorization revision. */
export interface NetworkAdmissionFacts {
  readonly revisionId: string;
  readonly policy: unknown;
}

/** Current storage authorization revision. */
export interface StorageAdmissionFacts {
  readonly revisionId: string;
  readonly protocol: string;
  readonly configuration: unknown;
  readonly secretVersionRef: string | null;
}

/** Authorized image-to-node directory entry. */
export interface DirectoryAdmissionFact {
  readonly nodeId: string;
  readonly machineId: string;
  readonly siteId: string;
  readonly provider: string;
  readonly architecture: string;
}

/** Semantic read port for current admission facts. */
export interface AdmissionFactsPort {
  consumer(consumerId: string): Promise<ConsumerAdmissionFacts | undefined>;
  imageAlias(imageId: string, alias: string): Promise<string | undefined>;
  imageVersion(versionId: string): Promise<ImageAdmissionFacts | undefined>;
  networkRevision(
    profileId: string,
  ): Promise<NetworkAdmissionFacts | undefined>;
  storageRevision(
    profileId: string,
  ): Promise<StorageAdmissionFacts | undefined>;
  authorizedDirectory(
    versionId: string,
    nodeIds?: readonly string[],
  ): Promise<readonly DirectoryAdmissionFact[]>;
  lifecyclePolicy(policyId?: string): Promise<string | undefined>;
  networkDenyBaseline(): Promise<
    | {
        readonly revisionId: string;
        readonly rules: unknown;
      }
    | undefined
  >;
}

/** Ticket fields needed by the atomic writer after admission is decided. */
export interface AdmissionCommitFacts {
  readonly consumerId: string;
  readonly consumerVersion: number;
  readonly maxQueued: number;
  readonly quotaSnapshot: unknown;
  readonly networkProfileId: string;
  readonly denyRevisionId: string;
  readonly storageGrants: readonly StorageGrantSelection[];
  readonly automaticLeaseHorizonSeconds?: number;
}

/** Policy defaults and IDs supplied by application composition. */
export interface AdmissionPreparationOptions {
  readonly now: () => number;
  readonly id: () => string;
  readonly queueTimeoutSeconds?: number;
  readonly provisioningTimeoutSeconds?: number;
}

/** Resolves current authorization and freezes an accepted application snapshot. */
export async function prepareAdmission(
  consumerId: string,
  request: AcquireRequest,
  facts: AdmissionFactsPort,
  options: AdmissionPreparationOptions,
) {
  const consumer = await facts.consumer(consumerId);
  if (!consumer?.active) throw new ApplicationError("not_found");
  const auth = record(consumer.authorization, "consumer authorization");
  const quota = record(consumer.quota, "consumer quota");
  const maximums = record(quota.maxResources, "consumer resource maximums");
  const cpuMillis = positiveInteger(
    maximums.cpuMillis,
    "maxResources.cpuMillis",
  );
  const memoryMiB = positiveInteger(
    maximums.memoryMiB,
    "maxResources.memoryMiB",
  );
  const scratchMiB = nonNegativeInteger(
    maximums.scratchMiB,
    "maxResources.scratchMiB",
  );
  const versionId = await resolveImage(consumerId, request, auth, facts);
  const networkProfileId = request.networkProfileId;
  if (!permits(auth.networkProfileIds, networkProfileId))
    throw new RangeError("Network profile is not authorized");
  const network = await facts.networkRevision(networkProfileId);
  if (!network) throw new RangeError("Network profile is unavailable");
  const storageGrants: StorageGrantSelection[] = [];
  for (const item of request.storage ?? []) {
    if (!permits(auth.storageProfileIds, item.storageProfileId))
      throw new RangeError("Storage profile is not authorized");
    const revision = await facts.storageRevision(item.storageProfileId);
    storageGrants.push(
      freezeStorageGrant(
        item,
        revision
          ? {
              revisionId: revision.revisionId,
              protocol: revision.protocol,
              configuration: revision.configuration,
              secretVersionRef: revision.secretVersionRef,
            }
          : undefined,
        options.id,
      ),
    );
  }
  const maxQueued = nonNegativeInteger(
    quota.maxQueuedTickets,
    "maxQueuedTickets",
  );
  const maxTtl = positiveInteger(
    quota.maxLeaseTtlSeconds,
    "maxLeaseTtlSeconds",
  );
  const nodeIds = auth.nodeIds === "all" ? undefined : stringList(auth.nodeIds);
  if (nodeIds && !nodeIds.length)
    throw new RangeError("Consumer has no authorized nodes");
  const directory = await facts.authorizedDirectory(versionId, nodeIds);
  const unique = <K extends keyof DirectoryAdmissionFact>(key: K) => [
    ...new Set(directory.map((entry) => entry[key])),
  ];
  const authorizedNodes = unique("nodeId");
  if (!authorizedNodes.length)
    throw new RangeError("No authorized node can run this image version");
  const explicitPolicy =
    request.lease?.expiryPolicyId ??
    (typeof quota.defaultExpiryPolicyId === "string"
      ? quota.defaultExpiryPolicyId
      : undefined);
  const lifecycleId = await facts.lifecyclePolicy(explicitPolicy);
  if (!lifecycleId) throw new Error("No lifecycle expiry policy is configured");
  const now = options.now();
  let normalized: AcceptedAcquireRequest;
  try {
    normalized = normalizeAcquireRequest(request, {
      resolvedImageVersionId: versionId,
      authorizedArchitectures: unique("architecture") as ("amd64" | "arm64")[],
      authorizedProviders: unique("provider"),
      authorizedSiteIds: unique("siteId"),
      authorizedMachineIds: unique("machineId"),
      authorizedNodeIds: authorizedNodes,
      resourceMaximums: { cpuMillis, memoryMiB, scratchMiB },
      maximumTtlSeconds: maxTtl,
      maximumLifetimeSeconds: positiveInteger(
        quota.maxLifetimeSeconds,
        "maxLifetimeSeconds",
      ),
      ...(options.queueTimeoutSeconds === undefined
        ? {}
        : { queueTimeoutSeconds: options.queueTimeoutSeconds }),
      ...(options.provisioningTimeoutSeconds === undefined
        ? {}
        : { provisioningTimeoutSeconds: options.provisioningTimeoutSeconds }),
      defaultExpiryPolicyId: lifecycleId,
    });
  } catch (error) {
    if (error instanceof NoMatchingEnvironmentError)
      throw new ApplicationError("environment_unsupported");
    throw error;
  }
  const contract = AcceptedAcquireRequestSchema.parse({
    ...normalized,
    storage: request.storage ?? [],
  });
  const deny = await facts.networkDenyBaseline();
  if (!deny) throw new Error("No platform network deny baseline is configured");
  const frozen = {
    selectionHash: digest(
      stable({
        accepted: contract,
        networkProfileRevisionId: network.revisionId,
        storage: storageGrants.map((grant) => grant.revisionId),
      }),
    ),
    acceptedAt: new Date(now).toISOString(),
    storage: frozenStorageBindings(storageGrants),
    network: freezeNetwork({
      kind: contract.kind,
      networkRevisionId: network.revisionId,
      policy: network.policy,
      denyRevisionId: deny.revisionId,
      denyRules: deny.rules,
      nextGrantId: options.id,
    }),
  };
  return {
    contract,
    versionId,
    networkRevisionId: network.revisionId,
    frozen,
    observedAtMs: now,
    commitFacts: {
      consumerId,
      consumerVersion: consumer.version,
      maxQueued,
      quotaSnapshot: consumer.quota,
      networkProfileId,
      denyRevisionId: deny.revisionId,
      storageGrants,
      ...(request.lease?.maximumLifetimeSeconds !== undefined &&
      contract.lease.maximumLifetimeSeconds > contract.lease.requestedSeconds
        ? {
            automaticLeaseHorizonSeconds: contract.lease.maximumLifetimeSeconds,
          }
        : {}),
    } satisfies AdmissionCommitFacts,
  };
}

async function resolveImage(
  consumerId: string,
  request: AcquireRequest,
  auth: Record<string, unknown>,
  facts: AdmissionFactsPort,
): Promise<string> {
  const image = request.image;
  let versionId: string;
  if ("versionId" in image) versionId = image.versionId;
  else {
    if (!permits(auth.imageIds, image.imageId))
      throw new RangeError("Image is not authorized");
    const alias = await facts.imageAlias(image.imageId, image.alias);
    if (!alias) throw new RangeError("Image alias is not published");
    versionId = alias;
  }
  const version = await facts.imageVersion(versionId);
  if (
    !version ||
    version.status !== "published" ||
    version.imageStatus !== "active" ||
    !permits(auth.imageIds, version.imageId) ||
    (version.ownerConsumerId && version.ownerConsumerId !== consumerId)
  )
    throw new RangeError("Image version is unavailable or unauthorized");
  return versionId;
}

function freezeNetwork(input: {
  kind: AcceptedAcquireRequest["kind"];
  networkRevisionId: string;
  policy: unknown;
  denyRevisionId: string;
  denyRules: unknown;
  nextGrantId: () => string;
}) {
  try {
    return freezeNetworkGrant(input);
  } catch (error) {
    if (error instanceof UnsupportedNetworkDestinationError)
      throw new ApplicationError("environment_unsupported");
    throw error;
  }
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`Invalid ${name}`);
  return value as Record<string, unknown>;
}

function permits(scope: unknown, value: string): boolean {
  return scope === "all" || (Array.isArray(scope) && scope.includes(value));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) &&
    value.every((entry) => typeof entry === "string")
    ? [...new Set(value)]
    : [];
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0)
    throw new Error(`Invalid ${field}`);
  return Number(value);
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0)
    throw new Error(`Invalid ${field}`);
  return Number(value);
}

function stable(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(object[key])}`)
    .join(",")}}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
