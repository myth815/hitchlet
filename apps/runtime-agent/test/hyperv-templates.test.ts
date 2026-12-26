import {
  chmod,
  mkdtemp,
  writeFile,
  mkdir,
  rm,
  symlink,
  stat,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, it, expect, vi } from "vitest";
import {
  hashHyperVExport,
  hyperVExportDigest,
  HyperVTemplateRegistry,
} from "../src/hyperv-templates.js";
import { HyperVParentChecks } from "../src/hyperv-parent-disks.js";
import {
  checkCachedToolDisk,
  listCachedToolDisks,
} from "../src/hyperv-tool-disks.js";
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true });
});
async function checkParentDrift(kind: "tool" | "template") {
  const r = await root();
  const checks = new HyperVParentChecks();
  const registry = new HyperVTemplateRegistry(
    join(r, "registry"),
    "00000000-0000-4000-8000-000000000001",
    checks,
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
  const available = async (wait = true) =>
    kind === "template"
      ? (await registry.facts(wait)).length === 1
      : (await listCachedToolDisks(r, checks, wait)).includes(digest);
  expect(await available()).toBe(true);
  // A permissions update changes ctime without changing the file contents.
  await chmod(path, 0o644);
  expect(await available()).toBe(false);
  await chmod(path, 0o444);
  if (process.platform !== "win32")
    vi.stubGlobal(
      "process",
      Object.create(process, { platform: { value: "win32" } }),
    );
  expect(await available(false)).toBe(false);
  expect(await available()).toBe(true);
  expect(await available(false)).toBe(true);
  // Preserve LastWriteTime on an in-place edit without changing the seal.
  await chmod(path, 0o644);
  await writeFile(path, "altered data");
  await utimes(path, modifiedAt, modifiedAt);
  await chmod(path, 0o444);
  const changed = await stat(path, { bigint: true });
  expect(changed.ino).toBe(s.ino);
  expect(changed.size).toBe(s.size);
  expect(changed.mtimeNs).toBe(s.mtimeNs);
  expect(changed.ctimeNs).not.toBe(s.ctimeNs);
  expect(await available()).toBe(false);
  if (kind === "tool")
    await expect(checkCachedToolDisk(r, digest, checks)).rejects.toThrow(
      "changed",
    );
}
it("rechecks tool parent ctime drift and rejects edits preserving mtime", () =>
  checkParentDrift("tool"));
it.runIf(process.platform === "win32")(
  "rechecks sealed Windows template parent ctime drift and rejects edits preserving mtime",
  () => checkParentDrift("template"),
);
it("does not reuse a parent digest if the identity changed during the read", async () => {
  const path = join(await root(), "parent.vhdx");
  await writeFile(path, "parent");
  const digest = createHash("sha256").update("parent").digest("hex");
  const checks = new HyperVParentChecks();
  const readIdentity = vi.fn(async () => "after");
  expect(await checks.matches(path, digest, "before", readIdentity, true)).toBe(
    false,
  );
  await expect(
    Promise.all([
      checks.matches(path, digest, "after", readIdentity, true),
      checks.matches(path, digest, "after", readIdentity, true),
    ]),
  ).resolves.toEqual([true, true]);
  expect(readIdentity).toHaveBeenCalledTimes(2);
});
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
