import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  engineWorkspaceDirectory,
  runtimeEngineWorkspaceRequestSchema,
} from "@hitchlet/contracts/internal";
import { EngineWorkspaceDirectories } from "../src/engine-workspaces.js";

it("retains data through reconstruction and removes only the volume's frozen directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-engine-workspaces-"));
  const name = "hitchlet-exact-lease-1-gateway-state";
  const storage = {
    kind: "local",
    path: root,
    revisionId: randomUUID(),
    backingId: "a".repeat(64),
  };
  const owner = {
    name,
    allocationId: "lease",
    generation: 1,
    contractHash: "b".repeat(64),
  };
  const request = (action: "prepare" | "inspect" | "remove") => {
    const parsed = runtimeEngineWorkspaceRequestSchema.parse({
      requestId: randomUUID(),
      installationId: "install",
      runtimeIdentityId: "runtime",
      nativeEngineId: "engine",
      action,
      storage,
      owner,
    });
    if (parsed.action === "probe")
      throw new Error("expected an allocation action");
    return parsed;
  };
  const path = engineWorkspaceDirectory(root, "runtime", name);
  const native = {
    name,
    driver: "local",
    options: { type: "none", o: "bind", device: path },
    labels: {
      "io.hitchlet.installation": "install",
      "io.hitchlet.allocation": owner.allocationId,
      "io.hitchlet.generation": "1",
      "io.hitchlet.contract": owner.contractHash,
    },
  };
  let active = true;
  let mounted = false;
  const connect = () =>
    new EngineWorkspaceDirectories(
      async () => (active ? native : undefined),
      async () => {
        if (mounted) throw new Error("still mounted");
      },
    );
  try {
    const original = connect();
    expect(await original.perform(request("inspect"), path)).toBe(false);
    expect(await original.perform(request("prepare"), path)).toBe(true);
    await writeFile(join(path, "work.txt"), "keep original");
    const restarted = connect();
    expect(await restarted.perform(request("inspect"), path)).toBe(true);
    await expect(restarted.perform(request("remove"), path)).rejects.toThrow(
      "does not authorize",
    );
    expect(await readFile(join(path, "work.txt"), "utf8")).toBe(
      "keep original",
    );

    active = false;
    mounted = true;
    await expect(restarted.perform(request("remove"), path)).rejects.toThrow(
      "still mounted",
    );
    const mismatch = {
      ...request("remove"),
      storage: {
        ...storage,
        kind: "local" as const,
        backingId: "c".repeat(64),
      },
    };
    await expect(restarted.perform(mismatch, path)).rejects.toThrow(
      "owner or storage revision",
    );
    mounted = false;
    expect(await restarted.perform(request("remove"), path)).toBe(false);
    await expect(readFile(join(path, "work.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(original.perform(request("prepare"), path)).rejects.toThrow(
      "does not authorize",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
