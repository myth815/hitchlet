import { expect, it, vi } from "vitest";
import {
  RegistryManifestReclaim,
  type RegistryReclaimGrant,
} from "../src/bootstrap/providers/runtime/registry-manifest-reclaim.js";
import {
  RegistryRepositoryLane,
  registryRepositoryIdentity,
} from "../src/bootstrap/providers/runtime/registry-repository-lane.js";

const target = {
  origin: "https://registry.example",
  repository: "hitchlet/archives",
  credential: { username: "controller", password: "fixture" },
};
const root: RegistryReclaimGrant["root"] = {
  source: "delta",
  digest: `sha256:${"b".repeat(64)}`,
  sizeBytes: 273,
};
const pin = `archive-${root.digest.slice(7)}`;
const grant: RegistryReclaimGrant = {
  ownerId: "owner",
  versionId: "version",
  replicaId: "replica",
  claimId: "claim",
  grantId: "grant",
  targetRef: "site",
  root,
  physicalId: registryRepositoryIdentity(target),
};
const distribution = { "Docker-Distribution-API-Version": "registry/2.0" };

function fixture(reply: typeof fetch) {
  const beginDelete = vi.fn(async () => true);
  const rejectDelete = vi.fn(async () => {});
  const lane = new RegistryRepositoryLane();
  const reclaim = {
    lane,
    beginDelete,
    rejectDelete,
    holdAbsence: async () => true,
    pinTag: () => pin,
  };
  const resolveTarget = vi.fn(
    async (): Promise<
      (typeof target & { reclaim: typeof reclaim }) | typeof target
    > => ({ ...target, reclaim }),
  );
  const fetcher = vi.fn(reply);
  return {
    beginDelete,
    fetcher,
    lane,
    resolveTarget,
    adapter: new RegistryManifestReclaim(
      { resolveTarget, resolveCatalog: async () => undefined },
      fetcher,
    ),
  };
}

it("keeps unknown, unauthorized and inconsistent readbacks pending", async () => {
  for (const response of [
    new Response("missing", { status: 404 }),
    Response.json(
      { errors: [{ code: "DENIED" }] },
      { status: 404, headers: distribution },
    ),
    Response.json(
      { errors: [{ code: "MANIFEST_UNKNOWN" }] },
      { status: 403, headers: distribution },
    ),
    Response.json(
      { errors: [{ code: "MANIFEST_UNKNOWN" }] },
      { status: 200, headers: distribution },
    ),
  ]) {
    const { adapter, beginDelete } = fixture(async (_url, init) =>
      init?.method === "HEAD"
        ? new Response(null, { status: 404, headers: distribution })
        : response,
    );
    expect(await adapter.reconcile(grant, async () => true)).toEqual({
      kind: "pending",
    });
    expect(beginDelete).not.toHaveBeenCalled();
  }
});

it("revalidates the original grant immediately before persisting a delete intent", async () => {
  const { adapter, beginDelete, fetcher } = fixture(async (_url, init) => {
    if (init?.method === "HEAD") {
      return new Response(null, {
        headers: {
          ...distribution,
          "Content-Type": "application/vnd.oci.image.manifest.v1+json",
          "Content-Length": String(root.sizeBytes),
          "Docker-Content-Digest": root.digest,
        },
      });
    }
    return Response.json(
      { name: target.repository, tags: [pin] },
      { headers: distribution },
    );
  });
  const revalidate = vi.fn(async () => false).mockResolvedValueOnce(true);
  expect(await adapter.reconcile(grant, revalidate)).toEqual({
    kind: "pending",
  });
  expect(revalidate.mock.calls).toEqual([[grant], [grant]]);
  expect(beginDelete).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual([
    "HEAD",
    "GET",
    "HEAD",
  ]);
});

it("withholds absence when the original grant changes during exact readback", async () => {
  const { adapter, beginDelete } = fixture(async (_url, init) =>
    init?.method === "HEAD"
      ? new Response(null, { status: 404, headers: distribution })
      : Response.json(
          { errors: [{ code: "MANIFEST_UNKNOWN" }] },
          { status: 404, headers: distribution },
        ),
  );
  const revalidate = vi.fn(async () => false).mockResolvedValueOnce(true);
  expect(await adapter.reconcile(grant, revalidate)).toEqual({
    kind: "pending",
  });
  expect(revalidate.mock.calls).toEqual([[grant], [grant]]);
  expect(beginDelete).not.toHaveBeenCalled();
});

it("re-resolves the controlled target after waiting for its publication lane", async () => {
  const { adapter, fetcher, lane, resolveTarget } = fixture(
    async () => new Response(),
  );
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const publishing = lane.run([grant.physicalId], async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const resolving = Promise.withResolvers<void>();
  const original = await resolveTarget();
  resolveTarget.mockImplementationOnce(async () => {
    resolving.resolve();
    return original;
  });
  const reclaiming = adapter.reconcile(grant, async () => true);
  await resolving.promise;
  resolveTarget.mockResolvedValue({
    ...target,
    repository: "hitchlet/reconfigured",
  });
  release.resolve();
  await publishing;
  expect(await reclaiming).toEqual({ kind: "pending" });
  expect(fetcher).not.toHaveBeenCalled();
});

it("does not certify the root absent if its exact canonical Storage pin still resolves", async () => {
  const { adapter, beginDelete } = fixture(async (url, init) => {
    if (String(url).endsWith("/" + pin))
      return new Response(null, { status: 200, headers: distribution });
    return init?.method === "HEAD"
      ? new Response(null, { status: 404, headers: distribution })
      : Response.json(
          { errors: [{ code: "MANIFEST_UNKNOWN" }] },
          { status: 404, headers: distribution },
        );
  });
  expect(await adapter.reconcile(grant, async () => true)).toEqual({
    kind: "pending",
  });
  expect(beginDelete).not.toHaveBeenCalled();
});
