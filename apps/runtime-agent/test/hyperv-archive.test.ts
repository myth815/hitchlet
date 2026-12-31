import { randomUUID, createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  realpath,
  writeFile,
  readFile,
  rm,
  rename,
  readdir,
  unlink,
  link,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, vi } from "vitest";
import {
  HyperVArchiveSessions,
  describeVhdxChain,
} from "../src/drivers/hyperv-archive.js";
import { archiveStagePartialName } from "../src/archive-stage-transfer.js";
import { HyperVRegistryStage } from "../src/drivers/hyperv-registry-stage.js";
import type { VmNativeArchiveStageSelection } from "@hitchlet/contracts/internal";

const digest = (s: string) =>
  "sha256:" + createHash("sha256").update(s).digest("hex");
function fixture(workspace = true) {
  const layers = ["base", "child", "tip"].map((s, i) => ({
    path: "C:\\storage\\dir" + i + "\\" + s + ".vhdx",
    dataWriteGuid: randomUUID(),
    digest: digest(s),
  }));
  const replica = {
    ...layers[2]!,
    layers,
    locationRef: layers[2]!.path,
    sizeBytes: 3,
    slotId: randomUUID(),
    replicaId: randomUUID(),
    chargedBytes: 3,
    parentDigest: layers[1]!.digest,
    parentDataWriteGuid: layers[1]!.dataWriteGuid,
    ...(workspace && {
      workspace: { diskId: randomUUID(), partitionId: randomUUID() },
    }),
  };
  const identity = {
    installationId: randomUUID(),
    runtimeIdentityId: randomUUID(),
    connectionRevisionId: randomUUID(),
    allocationId: randomUUID(),
    operationId: randomUUID(),
    purpose: "tenant" as const,
    controlVersion: 2,
    generation: 1,
  };
  const slot = workspace
    ? { kind: "workspace" as const, slotId: replica.slotId }
    : { kind: "system" as const };
  const selection = {
    readId: randomUUID(),
    identity,
    saveFence: {
      operationId: randomUUID(),
      ticketId: randomUUID(),
      leaseId: randomUUID(),
      allocationId: identity.allocationId,
      generation: 1,
      controlVersion: 2,
    },
    slot,
    stopPointId: randomUUID(),
    replicaId: replica.replicaId,
    locationRef: replica.locationRef,
    evidenceId: randomUUID(),
  };
  return { replica, identity, selection, parentVersionIds: [randomUUID()] };
}

it("pins one retired capture through close and emits Go-localizable, ordered members", async () => {
  const { replica, selection, identity, parentVersionIds } = fixture();
  const close = vi.fn(async () => {});
  const sessions = new HyperVArchiveSessions(
    {
      async withRetainedReplica(s, signal, read, parent) {
        expect(s).toEqual(selection);
        expect(parent).toBe(parentVersionIds[0]);
        signal.throwIfAborted();
        return read({ guestOs: "windows", mountStateDirectory: "", replica });
      },
    },
    identity,
    { exchange: vi.fn() },
    async () => ({
      kind: "pinned",
      sizes: [4, 5, 3],
      close,
      exited: new Promise<number | null>(() => {}),
    }),
  );
  const open = { kind: "open", selection, parentVersionIds };
  expect(await sessions.exchange({ ...open, parentVersionIds: [] })).toEqual({
    status: 400,
  });
  expect(
    await sessions.exchange({
      ...open,
      selection: {
        ...selection,
        identity: { ...identity, runtimeIdentityId: randomUUID() },
      },
    }),
  ).toEqual({ status: 409 });
  expect(await sessions.exchange(open)).toMatchObject({
    status: 200,
    body: {
      root: "C:\\storage",
      members: [
        { relativePath: "dir0/base.vhdx" },
        { relativePath: "dir1/child.vhdx" },
        { relativePath: "dir2/tip.vhdx" },
      ],
    },
  });
  expect(await sessions.exchange(open)).toEqual({ status: 409 });
  expect(close).not.toHaveBeenCalled();
  await sessions.exchange({ kind: "close", readId: selection.readId });
  expect(close).toHaveBeenCalledOnce();
  await sessions.closeAll();
  expect(() =>
    describeVhdxChain(
      { ...replica, parentDigest: digest("foreign") },
      [4, 5, 3],
    ),
  ).toThrow();
  replica.layers[0]!.path = "D:\\base.vhdx";
  expect(() => describeVhdxChain(replica, [4, 5, 3])).toThrow();
});

it.each(["legacy", "partial-relink", "reset"] as const)(
  "resumes %s and precisely releases the authenticated cold chain",
  async (interruption) => {
    const workspace = interruption === "legacy";
    const dir = await realpath(await mkdtemp(join(tmpdir(), "hv-stage-")));
    try {
      const { replica, selection, identity, parentVersionIds } =
        fixture(workspace);
      const { members } = describeVhdxChain(replica, [4, 5, 3]);
      const request: VmNativeArchiveStageSelection = {
        identity,
        ownerId: randomUUID(),
        replicaId: randomUUID(),
        sourceReplicaId: replica.replicaId,
        versionId: randomUUID(),
        slot: selection.slot,
        format: "vhdx",
        members: members.map(({ name, sizeBytes, digest }) => ({
          name,
          sizeBytes,
          digest,
        })),
        root: { digest: digest("root"), source: "delta", sizeBytes: 100 },
        backingPathDigest: digest(dir),
        parentVersionIds,
      };
      const relinks: boolean[] = [];
      let crash = true;
      const stage = new HyperVRegistryStage(
        { ...identity, storageRoots: [{ path: dir }] },
        async () => ({ path: dir, kind: "local", backingId: "a".repeat(64) }),
        { withRegistryStageRelease: async (_i, _head, erase) => erase() },
        async (layers, gpt, relink, guard) => {
          expect(gpt).toEqual(replica.workspace);
          relinks.push(relink);
          if (!relink) return layers;
          if (!guard) throw Error("missing exact relink guard");
          expect(JSON.parse(await readFile(guard.path, "utf8"))).toMatchObject({
            evidenceId: guard.evidenceId,
            relinkId: guard.relinkId,
            ids: guard.ids,
          });
          const interrupted = crash;
          crash = false;
          if (interrupted && workspace) throw Error("exit before relink");
          for (const l of layers.slice(1)) {
            await chmod(l.path, 0o600);
            await writeFile(l.path, "relinked");
            await chmod(l.path, 0o400);
            if (interrupted) throw Error("exit during relink");
            l.digest = digest("relinked");
            l.sizeBytes = 8;
          }
          return layers;
        },
      );
      const sessions = new HyperVArchiveSessions(
        { withRetainedReplica: vi.fn() },
        identity,
        stage,
      );
      const exchange = (kind: string, changes: Partial<typeof request> = {}) =>
        sessions.exchange({ kind, selection: { ...request, ...changes } });
      const prepare = "prepare-stage",
        accept = "accept-stage",
        release = "release-stage";
      for (const bad of [
        { members: request.members.toReversed() },
        { ownerId: "../escape" },
        { backingPathDigest: digest("wrong") },
        { format: "raw-disk" as const },
        {
          slot: workspace
            ? { kind: "system" as const }
            : { kind: "workspace" as const, slotId: randomUUID() },
        },
      ])
        expect((await exchange(prepare, bad)).status).not.toBe(200);
      const root = join(
        dir,
        ".hitchlet-hyperv-registry",
        identity.allocationId,
        request.replicaId,
      );
      const pre = await exchange(prepare);
      expect(pre).toMatchObject({ status: 200, body: { root } });
      const { transferId } = pre.body as { transferId: string };
      const paths = members.map((m) => join(root, m.name));
      const partial = join(
        root,
        archiveStagePartialName(transferId, members[0]!.name),
      );
      const foreignPartial = join(
        root,
        archiveStagePartialName(randomUUID(), members[0]!.name),
      );
      await writeFile(partial, "ba", { flag: "wx" });
      await writeFile(foreignPartial, "elsewhere", { flag: "wx" });
      expect((await exchange(prepare)).status).toBe(409);
      expect((await exchange(release)).status).toBe(409);
      expect(await readFile(foreignPartial, "utf8")).toBe("elsewhere");
      await unlink(foreignPartial);
      expect(await exchange(prepare)).toEqual(pre);
      expect((await exchange(accept)).status).toBe(409);
      await unlink(partial);
      const contents = ["base", "child", "tip"];
      for (const [i, p] of paths.entries())
        await writeFile(p, contents[i]!, { flag: "wx" });
      await writeFile(paths[2]!, "bad");
      expect((await exchange(accept)).status).toBe(409);
      expect(relinks).toEqual([]);
      await chmod(paths[2]!, 0o600);
      await writeFile(paths[2]!, "tip");
      expect((await exchange(accept)).status).toBe(409);
      const marker = join(root, "owner.json");
      const owner = JSON.parse(await readFile(marker, "utf8"));
      expect(owner.ids).toHaveLength(paths.length);
      expect(owner.layers).toBeUndefined();
      const abandoned = marker + "." + transferId + ".pending";
      await writeFile(abandoned, "{", { flag: "wx" });
      expect((await exchange(prepare, { ownerId: randomUUID() })).status).toBe(
        409,
      );
      expect(await readFile(abandoned, "utf8")).toBe("{");

      // Replacement at the same path must leave the process's original and
      // the unrelated replacement untouched, even with identical raw bytes.
      const moved = join(dir, "original-tip");
      await rename(paths[2]!, moved);
      await writeFile(paths[2]!, contents[2]!, { flag: "wx" });
      expect((await exchange(prepare)).status).toBe(409);
      expect(await readFile(paths[2]!, "utf8")).toBe(contents[2]);
      await unlink(paths[2]!);
      await rename(moved, paths[2]!);

      if (workspace) {
        // v13 persisted ids without a relink attempt id or a receipt.
        const { relinkId: _relinkId, ...legacy } = owner;
        await writeFile(marker, JSON.stringify(legacy));
      }
      if (interruption === "reset") {
        // An exit after the reset fence and one successful unlink.
        await writeFile(marker, JSON.stringify({ ...owner, resetting: true }));
        await chmod(paths[2]!, 0o600);
        await unlink(paths[2]!);
      }
      expect(await exchange(prepare)).toEqual(pre);
      const remaining = (await readdir(root)).sort();
      expect(remaining).toEqual(
        (workspace
          ? ["owner.json", ...members.map((m) => m.name)]
          : ["owner.json", members[0]!.name]
        ).sort(),
      );
      if (!workspace) {
        for (let index = 1; index < paths.length; index++)
          await writeFile(paths[index]!, contents[index]!, { flag: "wx" });
      }
      const first = await exchange(accept);
      expect(first).toMatchObject({
        status: 200,
        body: { chargedBytes: 20, locationRef: paths[2] },
      });
      expect(await exchange(accept)).toEqual(first);
      expect(await exchange(prepare)).toEqual(first);
      expect(relinks).toEqual([true, true, false, false]);
      expect((await exchange(release, { ownerId: randomUUID() })).status).toBe(
        409,
      );
      const unknown = join(root, "unknown");
      await writeFile(unknown, "unrelated");
      expect((await exchange(release)).status).toBe(409);
      expect(await readFile(unknown, "utf8")).toBe("unrelated");
      await unlink(unknown);
      await link(paths[0]!, join(dir, "extra"));
      expect((await exchange(release)).status).toBe(409);
      await unlink(join(dir, "extra"));
      expect(await exchange(release)).toMatchObject({
        status: 200,
        body: { kind: "absent" },
      });
      expect(await exchange(release)).toMatchObject({
        status: 200,
        body: { kind: "absent" },
      });
      await expect(readFile(paths[2]!)).rejects.toMatchObject({
        code: "ENOENT",
      });
      const scratch = { replicaId: randomUUID() };
      const prep = await exchange(prepare, scratch);
      expect(prep.status).toBe(200);
      const transfer = prep.body as { root: string; transferId: string };
      const pending = join(
        transfer.root,
        archiveStagePartialName(transfer.transferId, members[0]!.name),
      );
      await writeFile(pending, "ba", { flag: "wx" });
      expect(await exchange(release, scratch)).toMatchObject({
        status: 200,
        body: { kind: "absent" },
      });
      await expect(readFile(pending)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
