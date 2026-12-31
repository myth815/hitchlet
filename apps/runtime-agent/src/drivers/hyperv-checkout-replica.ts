import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  open,
  readFile,
  realpath,
  unlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EngineStorageBacking } from "@hitchlet/contracts/admin";
import { canonicalJson } from "@hitchlet/contracts/internal";
import type {
  HyperVCheckoutReceiver,
  HyperVStagedCheckout,
} from "./hyperv-checkout.js";

export function sameNativePath(first: string, second: string) {
  return process.platform === "win32"
    ? first.toLowerCase() === second.toLowerCase()
    : first === second;
}

export function checkoutHandoff(storagePath: string, operationId: string) {
  return resolve(
    storagePath,
    ".hitchlet-checkout-handoffs",
    operationId.toLowerCase(),
  );
}

export async function verifySealedReplica(
  path: string,
  file: Readonly<{ digest: string; sizeBytes: number }>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!sameNativePath(path, await realpath(path)))
    throw Error("Hyper-V sealed replica path changed");
  const info = await lstat(path, { bigint: true });
  if (
    !info.isFile() ||
    (info.mode & 0o222n) !== 0n ||
    info.size !== BigInt(file.sizeBytes)
  )
    throw Error("Hyper-V staged disk is no longer sealed");
  const sameFile = (current: typeof info) =>
    current.isFile() &&
    current.dev === info.dev &&
    current.ino === info.ino &&
    current.size === info.size &&
    current.mtimeNs === info.mtimeNs &&
    (current.mode & 0o222n) === 0n;
  const disk = await open(path, "r");
  try {
    if (!sameFile(await disk.stat({ bigint: true })))
      throw Error("Hyper-V replica changed before verification");
    const hash = createHash("sha256");
    for await (const chunk of disk.createReadStream({
      autoClose: false,
      ...(signal ? { signal } : {}),
    }))
      hash.update(chunk);
    if (
      `sha256:${hash.digest("hex")}` !== file.digest ||
      !sameFile(await disk.stat({ bigint: true }))
    )
      throw Error("Hyper-V replica content changed");
  } finally {
    await disk.close();
  }
  if (!sameFile(await lstat(path, { bigint: true })))
    throw Error("Hyper-V replica identity changed during verification");
  signal?.throwIfAborted();
  return { info, sameFile };
}

type ReplicaInput = Parameters<HyperVCheckoutReceiver>[0];

function describeCheckoutReplica(
  staging: EngineStorageBacking,
  operationId: string,
  replicaId: string,
  file: HyperVStagedCheckout["disks"][number],
) {
  const directory = checkoutHandoff(staging.path, operationId);
  const source = join(directory, file.slotId + ".vhdx");
  if (!sameNativePath(source, resolve(file.path)))
    throw Error("Hyper-V staged disk path changed");
  const path = join(directory, `replica-${replicaId.toLowerCase()}.vhdx`);
  const replica = {
    replicaId,
    locationRef: path,
    chargedBytes: file.sizeBytes,
    slotId: file.slotId,
    digest: file.digest,
    sizeBytes: file.sizeBytes,
    dataWriteGuid: file.dataWriteGuid,
    parentDigest: file.parentDigest,
    parentDataWriteGuid: file.parentDataWriteGuid,
    layers: [
      ...file.parentLayers,
      { path, digest: file.digest, dataWriteGuid: file.dataWriteGuid },
    ],
    ...(file.workspace ? { workspace: file.workspace } : {}),
  };
  return { directory, source, path, replica };
}

export async function protectReplica(
  staging: EngineStorageBacking,
  input: ReplicaInput,
  signal?: AbortSignal,
) {
  const { fence, stopPointId, target, file } = input;
  const { source, path, replica } = describeCheckoutReplica(
    staging,
    fence.operationId,
    target.replicaId,
    file,
  );
  const binding = createHash("sha256")
    .update(
      canonicalJson({ staging, fence, stopPointId, target, file, replica }),
    )
    .digest("hex");
  const { sameFile } = await verifySealedReplica(source, input.file, signal);
  // The second name protects the replica independently of staging cleanup.
  // Keeping it in this directory preserves the relative VHDX parent locator.
  try {
    await link(source, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!sameFile(await lstat(path, { bigint: true })))
    throw Error("Hyper-V replica identity changed");
  signal?.throwIfAborted();
  return {
    replica,
    evidenceId: await confirmReplicaEvidence(path + ".receipt.json", binding),
  };
}

const replicaEvidence = z
  .object({
    binding: z.string().regex(/^[a-f0-9]{64}$/u),
    evidenceId: z.uuid(),
  })
  .strict();
async function readReplicaEvidence(path: string, binding?: string) {
  const info = await lstat(path, { bigint: true });
  if (
    !info.isFile() ||
    info.size > 1024n ||
    !sameNativePath(path, await realpath(path))
  )
    throw Error("Hyper-V replica receipt changed");
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      opened.dev !== info.dev ||
      opened.ino !== info.ino ||
      opened.size !== info.size
    )
      throw Error("Hyper-V replica receipt changed");
    const buffer = Buffer.alloc(1025);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== Number(info.size))
      throw Error("Hyper-V replica receipt changed");
    const receipt = replicaEvidence.parse(
      JSON.parse(buffer.toString("utf8", 0, bytesRead)),
    );
    if (binding !== undefined && receipt.binding !== binding)
      throw Error("Hyper-V replica receipt does not match this operation");
    return receipt.evidenceId;
  } finally {
    await handle.close();
  }
}

export async function verifyCheckoutReadReplica(
  staging: EngineStorageBacking,
  file: HyperVStagedCheckout["disks"][number],
  expected: Readonly<{
    operationId: string;
    replicaId: string;
    evidenceId: string;
    locationRef: string;
    capture?: Pick<ReplicaInput, "fence" | "target" | "stopPointId">;
  }>,
  signal: AbortSignal,
) {
  const { directory, path, source, replica } = describeCheckoutReplica(
    staging,
    expected.operationId,
    expected.replicaId,
    file,
  );
  if (
    !sameNativePath(path, expected.locationRef) ||
    !sameNativePath(directory, await realpath(directory)) ||
    (await readReplicaEvidence(
      path + ".receipt.json",
      expected.capture &&
        createHash("sha256")
          .update(
            canonicalJson({ staging, ...expected.capture, file, replica }),
          )
          .digest("hex"),
    )) !== expected.evidenceId
  )
    throw Error("Hyper-V checkout content replica binding changed");
  const { info, sameFile } = await verifySealedReplica(path, file, signal);
  if (
    info.nlink !== 2n ||
    !sameNativePath(source, await realpath(source)) ||
    !sameFile(await lstat(source, { bigint: true }))
  )
    throw Error("Hyper-V checkout content replica custody changed");
  return replica;
}

async function confirmReplicaEvidence(path: string, binding: string) {
  try {
    return await readReplicaEvidence(path, binding);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = path + "." + randomUUID() + ".tmp";
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(
        JSON.stringify({ binding, evidenceId: randomUUID() }),
      );
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    await unlink(temporary);
  }
  return readReplicaEvidence(path, binding);
}
