import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  checkoutHandoff,
  protectReplica,
  verifyCheckoutReadReplica,
} from "../src/drivers/hyperv-checkout-replica.js";
import { windowsPowerShell } from "../src/windows-powershell.js";

it("reads only the sealed handoff and authenticates its exact persisted replica evidence", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hitchlet-hyperv-content-")),
  );
  try {
    const staging = {
      kind: "local" as const,
      path: root,
      backingId: "0".repeat(64),
    };
    const slotId = randomUUID();
    const replicaId = randomUUID();
    const operationId = randomUUID();
    const stopPointId = randomUUID();
    const directory = checkoutHandoff(root, operationId);
    await mkdir(directory, { recursive: true });
    const path = join(directory, slotId + ".vhdx");
    const bytes = Buffer.from("locally protected disk");
    await writeFile(path, bytes);
    await chmod(path, 0o444);
    const parentDigest = "sha256:" + "a".repeat(64);
    const parentDataWriteGuid = randomUUID();
    const file = {
      slotId,
      path,
      digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
      logicalBytes: 2 ** 30,
      parentDigest,
      parentDataWriteGuid,
      dataWriteGuid: randomUUID(),
      parentLayers: [
        {
          path: join(root, "sealed-base.vhdx"),
          digest: parentDigest,
          dataWriteGuid: parentDataWriteGuid,
        },
      ],
    };
    const capture = {
      fence: {
        operationId,
        ticketId: randomUUID(),
        leaseId: randomUUID(),
        allocationId: randomUUID(),
        generation: 1,
        controlVersion: 2,
      },
      stopPointId,
      target: {
        slot: { kind: "system" as const },
        parentVersionId: randomUUID(),
        replicaId,
      },
    };
    const captured = await protectReplica(staging, { ...capture, file });
    const selection = {
      operationId,
      replicaId,
      evidenceId: captured.evidenceId,
      locationRef: captured.replica.locationRef,
    };
    const signal = new AbortController().signal;
    const read = (expected = selection, readSignal = signal) =>
      verifyCheckoutReadReplica(staging, file, expected, readSignal);
    await expect(
      verifyCheckoutReadReplica(
        staging,
        file,
        { ...selection, capture },
        signal,
      ),
    ).resolves.toEqual(captured.replica);
    await expect(
      verifyCheckoutReadReplica(
        staging,
        file,
        {
          ...selection,
          capture: {
            ...capture,
            target: { ...capture.target, parentVersionId: randomUUID() },
          },
        },
        signal,
      ),
    ).rejects.toThrow("does not match");
    await expect(read()).resolves.toEqual(captured.replica);
    await expect(
      read({ ...selection, evidenceId: randomUUID() }),
    ).rejects.toThrow("replica binding changed");
    await expect(read({ ...selection, locationRef: path })).rejects.toThrow(
      "replica binding changed",
    );
    await expect(read(selection, AbortSignal.abort())).rejects.toThrow();

    const extra = join(directory, "unexpected.vhdx");
    await link(path, extra);
    await expect(read()).rejects.toThrow("replica custody changed");
    await unlink(extra);

    const receiptPath = selection.locationRef + ".receipt.json";
    const receipt = await readFile(receiptPath, "utf8");
    await writeFile(
      receiptPath,
      JSON.stringify({ ...JSON.parse(receipt), evidenceId: randomUUID() }),
    );
    await expect(read()).rejects.toThrow("replica binding changed");
    await writeFile(receiptPath, receipt);
    await expect(read()).resolves.toEqual(captured.replica);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

const pwsh = windowsPowerShell();
const hasPowerShell =
  spawnSync(pwsh, ["-NoLogo", "-NoProfile", "-Command", "exit 0"]).status === 0;
it.runIf(hasPowerShell)(
  "enumerates exact files and unloads the readonly native mount on close or failure",
  () => {
    const output = execFileSync(
      pwsh,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        fileURLToPath(
          new URL("./fixtures/hyperv-retained-content.ps1", import.meta.url),
        ),
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(output.trim()).toBe("retained content fixture verified");
  },
  35_000,
);
