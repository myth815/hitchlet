import { mkdtemp, open, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openHyperVScopedFile } from "../src/drivers/hyperv-retained-content.js";
it("reads exact positioned bytes from already verified readonly volume path without preceding contents", async () => {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "hitchlet-hyperv-seek-fixture-"),
  );
  try {
    const path = join(root, "sparse"),
      offset = 4 * 1024 ** 3,
      file = await open(path, "w");
    await file.write(Buffer.from("0123456789"), 0, 10, offset);
    await file.close();
    const selected = await openHyperVScopedFile(
      path,
      {
        kind: "file",
        metadata: {
          fileName: "sparse",
          contentType: "application/octet-stream",
          acceptRanges: true,
          contentLength: 4,
          contentRange: {
            start: offset + 2,
            endInclusive: offset + 5,
            totalBytes: offset + 10,
          },
        },
      },
      new AbortController().signal,
    );
    expect((await selected.chunks.next()).value.toString()).toBe("2345");
    expect((await selected.chunks.next()).done).toBe(true);
    await selected.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
