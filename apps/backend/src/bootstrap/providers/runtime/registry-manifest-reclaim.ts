import { randomUUID } from "node:crypto";
import {
  ArtifactTagSchema,
  OciDigestSchema,
  type ArtifactRegistryCredential,
  type Id,
} from "@hitchlet/contracts";
import type { RegistryObjectRef } from "@hitchlet/contracts/internal";
import {
  ArtifactRegistryError,
  OciRegistrySession,
} from "@hitchlet/oci-client";
import { z } from "zod";
import { archiveManifestMediaType } from "./registry-manifest-upload.js";
import {
  registryRepositoryIdentity,
  type RegistryRepositoryLane,
} from "./registry-repository-lane.js";

export type RegistryReclaimGrant = {
  readonly ownerId: Id;
  readonly versionId: Id;
  readonly replicaId: Id;
  readonly claimId: Id;
  readonly grantId: Id;
  readonly targetRef: Id;
  readonly root: RegistryObjectRef;
  readonly physicalId: string;
};

type ReclaimResult =
  | {
      readonly kind: "absent";
      readonly grant: RegistryReclaimGrant;
      readonly evidenceId: Id;
    }
  | { readonly kind: "pending" | "unsupported" };
type Revalidate = (grant: RegistryReclaimGrant) => Promise<boolean>;

type Repository = Parameters<typeof registryRepositoryIdentity>[0];

type ManagedRepository = {
  readonly lane: RegistryRepositoryLane;
  pinTag(digest: string): string;
  /** Atomically fence the exact still-valid grant before its first DELETE. */
  beginDelete(grant: RegistryReclaimGrant): Promise<boolean>;
  /** Release only the exact attempt after the native server explicitly refused DELETE. */
  rejectDelete(grant: RegistryReclaimGrant): Promise<void>;
  holdAbsence(grant: RegistryReclaimGrant): Promise<boolean>;
};

type ReclaimTarget = Repository & {
  readonly credential?: ArtifactRegistryCredential;
  /** Bound for an authoritative repository with complete visibility of tags and writers. */
  readonly reclaim?: ManagedRepository;
};

type ReclaimLocations = {
  resolveTarget(
    targetRef: Id,
    source: RegistryObjectRef["source"],
  ): Promise<ReclaimTarget | undefined>;
  resolveCatalog(artifactRef: Id): Promise<Repository | undefined>;
};

const pending = { kind: "pending" } as const;
const manifestAccept = archiveManifestMediaType.options.join(", ");
const tagPageSize = 32;
const tagsPage = z.object({
  name: z.string(),
  tags: z.array(ArtifactTagSchema).max(tagPageSize).nullable(),
});
const unknownManifest = z.object({
  errors: z.tuple([z.object({ code: z.literal("MANIFEST_UNKNOWN") })]),
});

/**
 * Removes an unreferenced manifest from a controlled, authenticated Distribution repository.
 * Publication and restore must acquire Storage pins inside the same repository lane and honor
 * an unsettled delete intent across restarts. Storage settles that intent using the exact receipt.
 */
export class RegistryManifestReclaim {
  constructor(
    private readonly locations: ReclaimLocations,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async resolve(
    targetRef: Id,
    source: RegistryObjectRef["source"],
  ): Promise<{ identity: string }> {
    const target = await this.locations.resolveTarget(targetRef, source);
    if (!target) throw new ArtifactRegistryError("registry_auth_required");
    return { identity: registryRepositoryIdentity(target) };
  }

  async resolveCatalog(artifactRef: Id): Promise<string | undefined> {
    const target = await this.locations.resolveCatalog(artifactRef);
    return target && registryRepositoryIdentity(target);
  }

  async reconcile(
    grant: RegistryReclaimGrant,
    revalidate: Revalidate,
  ): Promise<ReclaimResult> {
    try {
      const { root, physicalId, targetRef } = grant;
      OciDigestSchema.parse(root.digest);
      if (!Number.isSafeInteger(root.sizeBytes) || root.sizeBytes < 1)
        return pending;
      const target = await this.locations.resolveTarget(targetRef, root.source);
      if (!target || registryRepositoryIdentity(target) !== physicalId)
        return pending;
      const lane = target.reclaim?.lane;
      if (!lane) return { kind: "unsupported" };
      return await lane.run([physicalId], async () => {
        const current = await this.locations.resolveTarget(
          targetRef,
          root.source,
        );
        if (
          !current?.credential ||
          current.reclaim?.lane !== lane ||
          registryRepositoryIdentity(current) !== physicalId ||
          !(await revalidate(grant))
        )
          return pending;

        const registry = new OciRegistrySession(
          new URL(physicalId).origin,
          current.repository,
          current.credential,
          this.fetcher,
          true,
        );
        const path = manifestPath(registry, root.digest);
        const pin = ArtifactTagSchema.parse(
          current.reclaim.pinTag(root.digest),
        );
        if (!pin.includes(root.digest.slice(7))) return pending;
        const head = await request(registry, path, "HEAD");
        if (head.status === 404)
          return confirmAbsence(
            registry,
            grant,
            pin,
            head,
            revalidate,
            current.reclaim.holdAbsence,
          );
        if (
          !manifestMatches(head, root) ||
          !(await hasOnlyManagedPin(
            registry,
            current.repository,
            pin,
            root.digest,
          )) ||
          !(await revalidate(grant)) ||
          !(await current.reclaim.beginDelete(grant))
        )
          return pending;

        // An ambiguous response leaves the durable fence in place. The next reconcile only reads back.
        const deleted = await request(registry, path, "DELETE").catch(
          () => undefined,
        );
        if (
          deleted &&
          isDistribution(deleted) &&
          [401, 403, 405].includes(deleted.status)
        ) {
          await deleted.body?.cancel();
          await current.reclaim.rejectDelete(grant);
          return pending;
        }
        await deleted?.body?.cancel();
        return confirmAbsence(
          registry,
          grant,
          pin,
          await request(registry, path, "HEAD"),
          revalidate,
          current.reclaim.holdAbsence,
        );
      });
    } catch {
      return pending;
    }
  }
}

function manifestPath(registry: OciRegistrySession, reference: string): string {
  return registry.path(`/manifests/${reference}`);
}

function request(
  registry: OciRegistrySession,
  path: string,
  method: "HEAD" | "GET" | "DELETE",
) {
  return registry.request(path, {
    method,
    redirect: "error",
    headers: { Accept: manifestAccept, "Cache-Control": "no-cache, no-store" },
  });
}

function isDistribution(response: Response): boolean {
  return (
    response.headers.get("Docker-Distribution-API-Version") === "registry/2.0"
  );
}

function manifestMatches(head: Response, root: RegistryObjectRef): boolean {
  return (
    head.status === 200 &&
    isDistribution(head) &&
    head.headers.get("Docker-Content-Digest") === root.digest &&
    head.headers.get("Content-Length") === String(root.sizeBytes) &&
    archiveManifestMediaType.safeParse(head.headers.get("Content-Type")).success
  );
}

async function confirmAbsence(
  registry: OciRegistrySession,
  grant: RegistryReclaimGrant,
  pin: string,
  head: Response,
  revalidate: Revalidate,
  holdAbsence: (grant: RegistryReclaimGrant) => Promise<boolean>,
): Promise<ReclaimResult> {
  if (head.status !== 404 || !isDistribution(head)) return pending;
  const read = await request(
    registry,
    manifestPath(registry, grant.root.digest),
    "GET",
  );
  if (read.status !== 404 || !isDistribution(read)) {
    await read.body?.cancel();
    return pending;
  }
  if (!unknownManifest.safeParse(await registryJson(read)).success)
    return pending;
  // Digest absence alone is not the Storage-owned pin's retirement receipt.
  const pinPath = manifestPath(registry, pin);
  const pinHead = await request(registry, pinPath, "HEAD");
  if (pinHead.status !== 404 || !isDistribution(pinHead)) return pending;
  const pinRead = await request(registry, pinPath, "GET");
  if (pinRead.status !== 404 || !isDistribution(pinRead)) {
    await pinRead.body?.cancel();
    return pending;
  }
  return unknownManifest.safeParse(await registryJson(pinRead)).success &&
    (await revalidate(grant)) &&
    (await holdAbsence(grant))
    ? { kind: "absent", grant, evidenceId: randomUUID() }
    : pending;
}

async function hasOnlyManagedPin(
  registry: OciRegistrySession,
  repository: string,
  pin: string,
  digest: string,
): Promise<boolean> {
  let last = "";
  let hasPin = false;
  for (;;) {
    const query = new URLSearchParams({ n: String(tagPageSize) });
    if (last) query.set("last", last);
    const response = await request(
      registry,
      registry.path(`/tags/list?${query}`),
      "GET",
    );
    if (response.status !== 200 || !isDistribution(response)) {
      await response.body?.cancel();
      return false;
    }
    const page = tagsPage.parse(await registryJson(response));
    if (page.name !== repository) return false;
    const tags = page.tags ?? [];
    for (const tag of tags) {
      if (tag <= last) return false;
      last = tag;
    }
    const heads = await Promise.all(
      tags.map((tag) => request(registry, manifestPath(registry, tag), "HEAD")),
    );
    for (const [index, head] of heads.entries()) {
      const tagged = head.headers.get("Docker-Content-Digest");
      if (
        head.status !== 200 ||
        !isDistribution(head) ||
        !OciDigestSchema.safeParse(tagged).success
      )
        return false;
      if (tags[index] === pin) {
        if (tagged !== digest) return false;
        hasPin = true;
      } else if (tagged === digest) {
        return false;
      }
    }
    if (!response.headers.has("Link")) return hasPin;
    if (tags.length !== tagPageSize) return false;
  }
}

async function registryJson(response: Response): Promise<unknown> {
  if (
    response.headers.get("Content-Type")?.split(";")[0] !==
      "application/json" ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new ArtifactRegistryError("artifact_invalid");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
      size += value.byteLength;
      if (size > 64 * 1024) throw new ArtifactRegistryError("artifact_invalid");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
