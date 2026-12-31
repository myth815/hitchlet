import {
  chmod,
  mkdtemp,
  writeFile,
  mkdir,
  rm,
  symlink,
  stat,
  utimes,
  rename,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, it, expect, vi } from "vitest";
import {
  hashHyperVExport,
  hyperVExportDigest,
  HyperVTemplateRegistry,
} from "../src/hyperv-templates.js";
import {
  checkCachedToolDisk,
  listCachedToolDisks,
} from "../src/hyperv-tool-disks.js";
const roots: string[] = [];
vi.mock("node:fs", { spy: true });
vi.mock("@hitchlet/contracts/internal", async (importOriginal) => {
  const contracts =
    await importOriginal<typeof import("@hitchlet/contracts/internal")>();
  if (process.platform === "win32") return contracts;
  const { z } = await import("zod");
  const proof = contracts.hyperVTemplateProofSchema;
  const template = proof.shape.template;
  // The ACL-drift fixture uses real host files on Linux.
  return {
    ...contracts,
    hyperVTemplateProofSchema: proof.extend({
      template: template.extend({
        configPath: template.shape.configPath.or(z.string().startsWith("/")),
      }),
    }),
  };
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true });
});
async function checkParentDrift(kind: "tool" | "template") {
  const r = await root();
  const registry = new HyperVTemplateRegistry(
    join(r, "registry"),
    "00000000-0000-4000-8000-000000000001",
  );
  const bytes = "parent bytes";
  const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  const dir =
    kind === "template" ? join(r, "export") : join(r, digest.slice(7));
  await mkdir(dir);
  const path = join(dir, "disk.vhdx");
  await writeFile(path, bytes);
  const modifiedAt = new Date("2026-01-01T00:00:00Z");
  await utimes(path, modifiedAt, modifiedAt);
  await chmod(path, 0o444);
  const s = await stat(path, { bigint: true });
  const seal = join(dir, "seal.json");
  if (kind === "template") {
    await writeFile(join(dir, "base.vmcx"), "config");
    await registry.seal({
      name: "test",
      exportRoot: dir,
      configRelativePath: "base.vmcx",
      guestOs: "windows",
      generation: 2,
    });
  } else {
    await writeFile(
      seal,
      JSON.stringify({
        digest,
        vhdType: "Dynamic",
        identity: {
          file: [s.dev, s.ino, s.size, s.mtimeNs].join("/"),
          changeTimeNs: String(s.ctimeNs),
        },
      }),
    );
  }
  const available = async () =>
    kind === "template"
      ? (await registry.facts()).length === 1
      : (await listCachedToolDisks(r)).includes(digest);
  expect(await available()).toBe(true);
  const parentReads = vi.mocked(createReadStream);
  parentReads.mockClear();
  if (process.platform !== "win32")
    vi.stubGlobal(
      "process",
      Object.create(process, { platform: { value: "win32" } }),
    );
  // Reproduce the filesystem metadata effect of attaching a child, without a VM.
  let previousChange = s.ctimeNs;
  for (let attachment = 0; attachment < 20; attachment++) {
    await chmod(path, 0o644);
    await chmod(path, 0o444);
    const changed = await stat(path, { bigint: true });
    expect(changed.ino).toBe(s.ino);
    expect(changed.size).toBe(s.size);
    expect(changed.mtimeNs).toBe(s.mtimeNs);
    expect(changed.ctimeNs).not.toBe(previousChange);
    previousChange = changed.ctimeNs;
    expect(await Promise.all([available(), available()])).toEqual([true, true]);
    if (kind === "tool")
      await Promise.all([
        checkCachedToolDisk(r, digest),
        checkCachedToolDisk(r, digest),
      ]);
  }
  expect(parentReads.mock.calls.filter(([file]) => file === path)).toHaveLength(
    0,
  );
  if (kind === "tool") {
    await expect(checkCachedToolDisk(r, digest, "prewarm")).rejects.toThrow(
      "changed",
    );
  }
  await chmod(path, 0o644);
  expect(await available()).toBe(false);
  await utimes(path, modifiedAt, new Date("2026-02-01T00:00:00Z"));
  await chmod(path, 0o444);
  expect(await available()).toBe(false);
  await chmod(path, 0o644);
  await utimes(path, modifiedAt, modifiedAt);
  await chmod(path, 0o444);
  expect(await available()).toBe(true);
  if (kind === "template") {
    await chmod(join(dir, "base.vmcx"), 0o444);
    expect(await available()).toBe(false);
    return;
  }
  const replacement = join(r, "replacement");
  await writeFile(replacement, bytes);
  await utimes(replacement, modifiedAt, modifiedAt);
  await chmod(replacement, 0o444);
  await rename(path, join(r, "original"));
  await rename(replacement, path);
  expect(await available()).toBe(false);
}
it("shares a sealed tool parent across repeated Windows ctime changes without reading its bytes", () =>
  checkParentDrift("tool"));
it.runIf(process.platform === "win32")(
  "shares a sealed Windows template parent across repeated ctime changes",
  () => checkParentDrift("template"),
);
it("keeps a read-only Linux parent eligible on Windows only when its sealed bytes still match", async () => {
  const r = await root();
  const exportRoot = join(r, "export");
  await mkdir(exportRoot);
  const path = join(exportRoot, "linux-root.vhdx");
  const mtime = new Date("2026-01-01T00:00:00Z");
  await writeFile(join(exportRoot, "base.vmcx"), "config");
  await writeFile(path, "sealed");
  await utimes(path, mtime, mtime);
  await chmod(path, 0o444);
  const original = await stat(path, { bigint: true });
  const registry = new HyperVTemplateRegistry(
    join(r, "registry"),
    "00000000-0000-4000-8000-000000000001",
  );
  const seal = await registry.seal({
    name: "linux",
    exportRoot,
    configRelativePath: "base.vmcx",
    guestOs: "linux",
    generation: 2,
  });
  if (process.platform !== "win32")
    vi.stubGlobal(
      "process",
      Object.create(process, { platform: { value: "win32" } }),
    );
  const parentReads = vi.mocked(createReadStream);
  parentReads.mockClear();

  await chmod(path, 0o644);
  expect(await registry.facts()).toEqual([]);
  await chmod(path, 0o444);
  expect((await stat(path, { bigint: true })).ctimeNs).not.toBe(
    original.ctimeNs,
  );
  const observations = await Promise.all([registry.facts(), registry.facts()]);
  for (const facts of observations)
    expect(facts[0]?.artifactDigest).toBe(seal.artifactDigest);
  expect(parentReads.mock.calls.filter(([file]) => file === path)).toHaveLength(
    1,
  );

  await chmod(path, 0o644);
  await writeFile(path, "edited");
  await utimes(path, mtime, mtime);
  await chmod(path, 0o444);
  const edited = await stat(path, { bigint: true });
  expect([edited.dev, edited.ino, edited.size, edited.mtimeNs]).toEqual([
    original.dev,
    original.ino,
    original.size,
    original.mtimeNs,
  ]);
  expect(await registry.facts()).toEqual([]);
});
it.runIf(process.platform === "win32" || process.getuid?.() !== 0)(
  "denies an ordinary writer access to the sealed parent",
  async () => {
    const path = join(await root(), "parent.vhdx");
    await writeFile(path, "parent");
    await chmod(path, 0o444);
    await expect(
      writeFile(path, "change", { flag: "r+" }),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/^(EPERM|EACCES)$/),
    });
  },
);
async function root() {
  const r = await mkdtemp(join(tmpdir(), "hitchlet-export-"));
  roots.push(r);
  return r;
}
it("streams every nested export file so changing a VHDX changes content identity", async () => {
  const r = await root();
  await mkdir(join(r, "Virtual Machines"));
  await mkdir(join(r, "Virtual Hard Disks"));
  await writeFile(join(r, "Virtual Machines/base.vmcx"), "config");
  const bytes = Buffer.alloc(2 * 1024 * 1024, 27);
  await writeFile(join(r, "Virtual Hard Disks/disk.vhdx"), bytes);
  const files = await hashHyperVExport(r);
  const template = {
    name: "ubuntu-amd64",
    template: { guestOs: "linux", architecture: "amd64", generation: 2 },
  } as const;
  const relocated = await root();
  await mkdir(join(relocated, "Virtual Machines"));
  await mkdir(join(relocated, "Virtual Hard Disks"));
  await writeFile(join(relocated, "Virtual Machines/base.vmcx"), "config");
  await writeFile(join(relocated, "Virtual Hard Disks/disk.vhdx"), bytes);
  expect(hyperVExportDigest(template, await hashHyperVExport(relocated))).toBe(
    hyperVExportDigest(template, files),
  );
  expect(files).toHaveLength(2);
  expect(files.find((f) => f.path.endsWith("vhdx"))).toMatchObject({
    size: String(bytes.length),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  bytes[0] = 99;
  await writeFile(join(r, "Virtual Hard Disks/disk.vhdx"), bytes);
  const changed = await hashHyperVExport(r);
  expect(hyperVExportDigest(template, changed)).not.toBe(
    hyperVExportDigest(template, files),
  );
  expect(changed.find((f) => f.path.endsWith("vhdx"))?.sha256).not.toBe(
    files.find((f) => f.path.endsWith("vhdx"))?.sha256,
  );
});
it("requires immutable Windows parents for registration while allowing a writable export to be packed", async () => {
  const r = await root();
  const disk = join(r, "system.VHDX");
  await writeFile(disk, "OS");
  const packed = await hashHyperVExport(r);
  await expect(hashHyperVExport(r, true)).rejects.toThrow("read-only");
  await chmod(disk, 0o444);
  expect((await hashHyperVExport(r, true))[0]?.sha256).toBe(packed[0]?.sha256);
});

it("rejects an ambiguous VM config when packing or importing an export", async () => {
  const r = await root();
  await writeFile(join(r, "first.vmcx"), "first");
  await writeFile(join(r, "second.vmcx"), "second");
  await writeFile(join(r, "disk.vhdx"), "disk");
  const registry = new HyperVTemplateRegistry(
    join(r, "registry"),
    "00000000-0000-4000-8000-000000000001",
  );
  const descriptor = {
    name: "ubuntu",
    exportRoot: r,
    configRelativePath: "first.vmcx",
    guestOs: "linux",
    generation: 2,
  } as const;
  const expectedDigest = hyperVExportDigest(
    { ...descriptor, template: { ...descriptor, architecture: "amd64" } },
    await hashHyperVExport(r),
  );
  await expect(registry.seal(descriptor, true)).rejects.toThrow("single VM");
  await expect(
    registry.seal({
      ...descriptor,
      configRelativePath: "second.vmcx",
      expectedDigest,
    }),
  ).rejects.toThrow("single VM");
  expect(await registry.facts()).toEqual([]);
});
it("does not follow links out of an export or report malformed registry as a template", async () => {
  const r = await root();
  await writeFile(join(r, "foreign"), "unrelated");
  await mkdir(join(r, "bundle"));
  await symlink(join(r, "foreign"), join(r, "bundle/disk.vhdx"));
  await expect(hashHyperVExport(join(r, "bundle"))).rejects.toThrow("links");
  const registry = join(r, "registry");
  await mkdir(registry);
  await writeFile(join(registry, "bad.json"), "{}");
  expect(
    await new HyperVTemplateRegistry(
      registry,
      "00000000-0000-4000-8000-000000000001",
    ).facts(),
  ).toEqual([]);
});
