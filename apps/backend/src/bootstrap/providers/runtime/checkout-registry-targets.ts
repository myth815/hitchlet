import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  ArtifactRepositorySchema,
  ArtifactSourceSchema,
  ArtifactRegistryCredentialSchema,
  SaveArtifactSourceSchema,
} from "@hitchlet/contracts";
import type { RegistryObjectRef } from "@hitchlet/contracts/internal";
import {
  ArtifactRegistryError,
  DistributionRepository,
  privateRegistryPrefix,
  registryPinTag,
} from "@hitchlet/oci-client";
import { SQLiteArtifactSourceStore } from "@hitchlet/sqlite/images";
import type { Storage } from "@hitchlet/sqlite";
import type { SecretReader } from "@hitchlet/runtime-client";
import { RegistryDeleteIntents } from "./registry-delete-intents.js";
import {
  RegistryRepositoryLane,
  registryRepositoryIdentity,
} from "./registry-repository-lane.js";
import { RegistryManifestReclaim } from "./registry-manifest-reclaim.js";

const repository = ArtifactRepositorySchema.refine(
  (value) => value.startsWith(privateRegistryPrefix),
  "Storage Registry repositories are private",
);
const source = z.union([
  z.strictObject({
    artifactSourceId: ArtifactSourceSchema.shape.id,
    repository,
    managedReclaim: z.boolean().optional(),
  }),
  z.strictObject({
    origin: SaveArtifactSourceSchema.shape.origin,
    credentialRef: z.string().min(1).optional(),
    repository,
    managedReclaim: z.boolean().optional(),
  }),
]);
const target = z.strictObject({
  id: z.uuid(),
  siteIds: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(128)
        .regex(/^[^\u0000-\u001f\u007f]+$/u),
    )
    .default([]),
  sources: z.strictObject({
    artifact: source,
    delta: source,
    snapshot: source,
  }),
  autoArchive: z
    .strictObject({
      checkout: z.boolean().default(true),
      system: z.boolean().default(true),
      workspace: z.boolean().default(true),
    })
    .default({ checkout: true, system: true, workspace: true }),
});
const configuration = z
  .strictObject({
    targets: z.array(target).min(1),
    defaultTargetId: z.uuid().optional(),
  })
  .superRefine((value, ctx) => {
    const ids = value.targets.map((x) => x.id);
    const sites = value.targets.flatMap((x) => x.siteIds);
    if (
      new Set(ids).size !== ids.length ||
      new Set(sites).size !== sites.length ||
      (value.defaultTargetId && !ids.includes(value.defaultTargetId))
    )
      ctx.addIssue({
        code: "custom",
        message: "Duplicate or unknown Storage Registry target",
      });
  });

/** Logical Registry categories map to operator-configured independent endpoints, invisible to consumers. */
export async function createCheckoutRegistryTargets(
  storage: Storage,
  secrets: SecretReader | undefined,
  file: string,
) {
  const config = configuration.parse(JSON.parse(await readFile(file, "utf8")));
  const catalog = new SQLiteArtifactSourceStore(storage);
  const intents = new RegistryDeleteIntents(storage);
  const lane = new RegistryRepositoryLane((keys) =>
    intents.assertAvailable(keys),
  );
  const categories = ["artifact", "delta", "snapshot"] as const;
  const byId = new Map(config.targets.map((t) => [t.id, t]));
  const bySite = new Map(
    config.targets.flatMap((t) =>
      t.siteIds.map((site) => [site, t.id] as const),
    ),
  );
  async function endpoint(
    targetRef: string,
    kind: RegistryObjectRef["source"],
  ) {
    const configured = byId.get(targetRef)?.sources[kind];
    if (!configured) throw new ArtifactRegistryError("registry_unavailable");
    const record =
      "artifactSourceId" in configured
        ? await catalog.find(configured.artifactSourceId)
        : undefined;
    if ("artifactSourceId" in configured && !record)
      throw new ArtifactRegistryError("registry_unavailable");
    const origin =
      record?.source.origin ??
      ("origin" in configured ? configured.origin : undefined);
    if (!origin) throw new ArtifactRegistryError("registry_unavailable");
    const credentialRef =
      record?.credentialRef ??
      ("credentialRef" in configured ? configured.credentialRef : undefined);
    if (credentialRef && !secrets)
      throw new ArtifactRegistryError("registry_auth_required");
    const credential = credentialRef
      ? ArtifactRegistryCredentialSchema.parse(
          JSON.parse(await secrets!.get(credentialRef)),
        )
      : undefined;
    return {
      origin,
      repository: configured.repository,
      ...(credential && { credential }),
    };
  }
  async function identities(
    targetRefs: readonly string[],
    kinds: readonly RegistryObjectRef["source"][] = categories,
  ): Promise<string[]> {
    const result = await Promise.all(
      [...new Set(targetRefs)].flatMap((target) =>
        [...new Set(kinds)].map(async (kind) =>
          registryRepositoryIdentity(await endpoint(target, kind)),
        ),
      ),
    );
    return [...new Set(result)].sort();
  }
  async function acquireRepositories(
    targetRefs: readonly string[],
    kinds: readonly RegistryObjectRef["source"][] = categories,
  ): Promise<() => void> {
    const keys = await identities(targetRefs, kinds);
    const release = await lane.acquire(keys);
    try {
      if (
        JSON.stringify(keys) !==
        JSON.stringify(await identities(targetRefs, kinds))
      )
        throw new ArtifactRegistryError("registry_unavailable");
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }
  async function withRepositories<T>(
    targetRefs: readonly string[],
    action: () => Promise<T>,
    kinds: readonly RegistryObjectRef["source"][] = categories,
  ): Promise<T> {
    const release = await acquireRepositories(targetRefs, kinds);
    try {
      return await action();
    } finally {
      release();
    }
  }
  // All aliases must opt in; no artifact/source-catalog repo is destructively managed.
  // Only an exclusively controlled private delta/snapshot repo is eligible.
  const reclaim = new RegistryManifestReclaim({
    resolveTarget: async (targetRef, kind) => {
      const resolved = await endpoint(targetRef, kind),
        physical = registryRepositoryIdentity(resolved);
      if (kind === "artifact" || !resolved.credential) return resolved;
      let exclusivelyManaged = true;
      for (const candidate of byId.values())
        for (const category of categories) {
          const source = candidate.sources[category];
          // A missing alias cannot establish complete writer visibility.
          let other;
          try {
            other = await endpoint(candidate.id, category);
          } catch {
            exclusivelyManaged = false;
            continue;
          }
          if (
            registryRepositoryIdentity(other) === physical &&
            (category === "artifact" ||
              "artifactSourceId" in source ||
              source.managedReclaim !== true)
          )
            exclusivelyManaged = false;
        }
      return exclusivelyManaged
        ? {
            ...resolved,
            reclaim: {
              lane,
              pinTag: registryPinTag,
              beginDelete: (g) => intents.begin(g),
              holdAbsence: (g) => intents.holdAbsence(g),
              rejectDelete: (g) => intents.reject(g),
            },
          }
        : resolved;
    },
    resolveCatalog: async (ref) => {
      const at = ref.lastIndexOf("@");
      if (at < 1) return undefined;
      const name = ref.slice(0, at),
        slash = name.indexOf("/");
      if (slash < 1) return undefined;
      const host = name.slice(0, slash),
        repo = ArtifactRepositorySchema.safeParse(
          name.slice(slash + 1).replace(/:[^/]+$/u, ""),
        );
      if (!repo.success) return undefined;
      const origins = new Set<string>();
      const rows = await storage.all<{ origin: string }>(
        "SELECT origin FROM artifact_sources",
      );
      for (const row of rows) {
        if (new URL(row.origin).host === host)
          origins.add(new URL(row.origin).origin);
      }
      for (const candidate of byId.values())
        for (const category of categories) {
          try {
            const ep = await endpoint(candidate.id, category);
            if (new URL(ep.origin).host === host)
              origins.add(new URL(ep.origin).origin);
          } catch {}
        }
      return origins.size === 1
        ? { origin: [...origins][0]!, repository: repo.data }
        : undefined;
    },
  });
  const targetForSite = (siteId: string) =>
    bySite.get(siteId) ?? config.defaultTargetId;
  return {
    endpoint,
    targetForSite,
    acquireRepositories,
    withRepositories,
    reclaim,
    automaticForSite: (
      siteId: string,
      kind: "checkout" | "system" | "workspace",
    ) => {
      const id = targetForSite(siteId);
      return !!id && byId.get(id)?.autoArchive[kind] === true;
    },
    repository: async (
      targetRef: string,
      kind: RegistryObjectRef["source"],
    ) => {
      const ep = await endpoint(targetRef, kind);
      return new DistributionRepository(
        ep.origin,
        ep.repository,
        ep.credential,
      );
    },
  };
}
export type CheckoutRegistryTargets = Awaited<
  ReturnType<typeof createCheckoutRegistryTargets>
>;
