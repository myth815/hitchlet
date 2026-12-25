import {
  chmod,
  mkdtemp,
  writeFile,
  mkdir,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, it, expect } from "vitest";
import {
  hashHyperVExport,
  hyperVExportDigest,
  HyperVTemplateRegistry,
} from "../src/hyperv-templates.js";
const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0))
    await rm(r, { recursive: true, force: true });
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
