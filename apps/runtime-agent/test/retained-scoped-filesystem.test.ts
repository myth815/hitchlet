import {
  mkdtemp,
  mkdir,
  open,
  rm,
  symlink,
  writeFile,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openRetainedScopedFilesystem as view } from "../src/retained-scoped-filesystem.js";
it("directory pages list only immediate metadata and range at 4 GiB directly reads requested bytes", async () => {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "hitchlet-scope-fixture-"),
  );
  try {
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "sub", "nested"), "unrelated");
    const file = await open(join(root, "huge"), "w");
    const offset = 4 * 1024 ** 3;
    await file.write(Buffer.from("0123456789"), 0, 10, offset);
    await file.close();
    await symlink("/etc", join(root, "escape"));
    const first = await view(root, { kind: "directory", limit: 1 });
    expect(first.metadata).toMatchObject({
      kind: "directory",
      items: [{ kind: "file", name: "huge", sizeBytes: offset + 10 }],
    });
    const nextCursor = (first.metadata as { nextCursor: string }).nextCursor;
    expect(nextCursor).toBeTruthy();
    await first.close();
    const second = await view(root, { kind: "directory", cursor: nextCursor });
    expect(second.metadata).toEqual({
      kind: "directory",
      items: [{ kind: "directory", name: "sub" }],
      nextCursor: null,
    });
    await second.close();
    const selected = await view(root, {
      kind: "file",
      path: "huge",
      range: { start: offset + 2, endInclusive: offset + 5 },
    });
    expect(selected.metadata).toMatchObject({
      kind: "file",
      metadata: {
        contentLength: 4,
        contentRange: {
          start: offset + 2,
          endInclusive: offset + 5,
          totalBytes: offset + 10,
        },
      },
    });
    const bytes = await selected.chunks.next();
    expect(bytes.value.toString()).toBe("2345");
    expect((await selected.chunks.next()).done).toBe(true);
    await selected.close();
    await expect(
      view(root, { kind: "file", path: "escape/passwd" }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      view(root, { kind: "file", path: "huge", range: { start: offset + 10 } }),
    ).rejects.toMatchObject({ status: 416, size: offset + 10 });
    await expect(
      view(root, { kind: "directory", path: "../etc" }),
    ).rejects.toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
