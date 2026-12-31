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
import {
  canonicalJson,
  type HyperVCheckoutCaptureAction,
  type HyperVCheckoutCaptureResult,
  type HyperVLocalCheckoutReplica,
  type HyperVInteractiveReceipt,
  hyperVRuntimeCredentialResponseSchema,
  type HyperVInspection,
  type HyperVConsoleResult,
  hyperVRuntimeActionRequestSchema,
  hyperVRuntimeActionResponseSchema,
  hyperVRuntimeConsoleResponseSchema,
  hyperVRuntimeCheckoutCaptureResponseSchema,
  hyperVRuntimeFactsRequestSchema,
  hyperVRuntimeFactsResponseSchema,
  hyperVActionIdentity,
} from "@hitchlet/contracts/internal";
import type {
  HyperVLocalDriver,
  HyperVProvisionAttempt,
} from "./drivers/hyperv.js";
import type { HyperVCheckoutReceiver } from "./drivers/hyperv-checkout.js";
import type { FileJournal } from "./journal.js";
import { currentCommandSignal } from "./command-exec.js";
import {
  createVmRuntimeOperations,
  createVmRuntimeServer,
  type VmRuntimeServerConfig,
} from "./vm-server.js";

type HyperVRuntimeDriver = Pick<
  HyperVLocalDriver,
  | "inspect"
  | "reconcile"
  | "stop"
  | "power"
  | "destroy"
  | "facts"
  | "bootstrapApply"
  | "consoleCredentials"
  | "console"
> &
  Partial<Pick<HyperVLocalDriver, "captureStoppedCheckout">>;

/** Internal composition only; it does not register rentable Hyper-V capability. */
export function createHyperVRuntimeOperations(
  config: Pick<
    VmRuntimeServerConfig,
    "installationId" | "runtimeIdentityId" | "nativeRuntimeNamespaceId"
  >,
  driver: HyperVRuntimeDriver,
  journal: FileJournal,
  templates: () => Promise<
    import("@hitchlet/contracts/internal").HyperVTemplateProof[]
  > = async () => [],
) {
  return createVmRuntimeOperations(config, journal, {
    actionRequest: hyperVRuntimeActionRequestSchema,
    actionResponse: z.union([
      hyperVRuntimeActionResponseSchema,
      hyperVRuntimeConsoleResponseSchema,
      hyperVRuntimeCredentialResponseSchema,
      hyperVRuntimeCheckoutCaptureResponseSchema,
    ]),
    factsRequest: hyperVRuntimeFactsRequestSchema,
    factsResponse: hyperVRuntimeFactsResponseSchema,
    identity: hyperVActionIdentity,
    facts: async ({ storagePath }) => ({
      ...(await driver.facts(storagePath)),
      nativeRuntimeNamespaceId: config.nativeRuntimeNamespaceId,
      templates: await templates(),
    }),
    execute: async (
      action,
      controllerEpoch,
      signal,
    ): Promise<
      | HyperVInspection
      | HyperVConsoleResult
      | HyperVInteractiveReceipt
      | HyperVCheckoutCaptureResult
    > => {
      if (action.kind === "checkout.capture")
        return captureCheckout(driver, action, signal);
      const attempt: HyperVProvisionAttempt | undefined =
        "provisionAttemptId" in action && action.provisionAttemptId
          ? { id: action.provisionAttemptId, controllerEpoch, signal }
          : undefined;
      return action.kind === "power"
        ? driver.power(action.identity, action.target, action.action)
        : action.kind === "console.credentials"
          ? driver.consoleCredentials(action.request)
          : action.kind === "console"
            ? driver.console(action.request)
            : action.kind === "bootstrap.apply"
              ? driver.bootstrapApply(action.request, attempt)
              : action.kind === "reconcile"
                ? driver.reconcile(action.request, attempt)
                : action.kind === "inspect"
                  ? driver.inspect(
                      action.identity,
                      action.expectedVmId,
                      attempt,
                    )
                  : action.kind === "destroy"
                    ? driver.destroy(
                        action.identity,
                        action.orphanedVmId,
                        action.projectDisposition,
                      )
                    : driver.stop(action.identity, action.projectDisposition);
    },
  });
}

export function createHyperVRuntimeServer(
  config: VmRuntimeServerConfig,
  driver: HyperVRuntimeDriver,
  journal: FileJournal,
  templates: () => Promise<
    import("@hitchlet/contracts/internal").HyperVTemplateProof[]
  > = async () => [],
) {
  return createVmRuntimeServer(
    config,
    "hyperv",
    createHyperVRuntimeOperations(config, driver, journal, templates),
  );
}

async function captureCheckout(
  driver: HyperVRuntimeDriver,
  action: HyperVCheckoutCaptureAction,
  requestSignal?: AbortSignal,
): Promise<HyperVCheckoutCaptureResult> {
  if (!driver.captureStoppedCheckout)
    throw Error("Hyper-V checkout capture is unavailable");
  const deadlineSignal = currentCommandSignal();
  const signal =
    requestSignal && deadlineSignal
      ? AbortSignal.any([requestSignal, deadlineSignal])
      : (requestSignal ?? deadlineSignal);
  signal?.throwIfAborted();
  const replicas: HyperVLocalCheckoutReplica[] = [];
  const { identity, vmId, plan, staging, execution } = action;
  // Revalidate even when the driver replays a previously staged stop point.
  const current = (await driver.facts(staging.path)).storageLocation;
  if (
    current?.backingId !== staging.backingId ||
    current.kind !== staging.kind ||
    !sameNativePath(resolve(current.path), resolve(staging.path))
  )
    throw Error("Hyper-V capture storage backing changed");
  signal?.throwIfAborted();
  const proof = await driver.captureStoppedCheckout(
    identity,
    vmId,
    plan,
    staging,
    async (input) => {
      const { replica, evidenceId } = await protectReplica(
        staging,
        input,
        signal,
      );
      replicas.push(replica);
      return {
        ...input.target,
        ...replica,
        stopPointId: input.stopPointId,
        logicalBytes: input.file.logicalBytes,
        evidenceId,
      };
    },
    execution
      ? {
          checkpoint: execution.checkpoint,
          ...(execution.guestFlushOperationId
            ? { guestFlushOperationId: execution.guestFlushOperationId }
            : {}),
        }
      : undefined,
  );
  signal?.throwIfAborted();
  return { identity, vmId, proof, replicas };
}

function sameNativePath(first: string, second: string) {
  return process.platform === "win32"
    ? first.toLowerCase() === second.toLowerCase()
    : first === second;
}

async function protectReplica(
  staging: HyperVCheckoutCaptureAction["staging"],
  input: Parameters<HyperVCheckoutReceiver>[0],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { fence, file, stopPointId, target } = input;
  const root = resolve(
    staging.path,
    ".hitchlet-checkout-handoffs",
    fence.operationId.toLowerCase(),
  );
  const source = join(root, file.slotId + ".vhdx");
  if (
    !sameNativePath(source, resolve(file.path)) ||
    !sameNativePath(source, await realpath(source))
  )
    throw Error("Hyper-V staged disk path changed");
  const info = await lstat(source, { bigint: true });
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
  const disk = await open(source, "r");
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
  signal?.throwIfAborted();
  const path = join(root, `replica-${target.replicaId.toLowerCase()}.vhdx`);
  // The second name protects the replica independently of staging cleanup.
  // Keeping it in this directory preserves the relative VHDX parent locator.
  try {
    await link(source, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!sameFile(await lstat(path, { bigint: true })))
    throw Error("Hyper-V replica identity changed");
  const replica = {
    replicaId: target.replicaId,
    locationRef: path,
    chargedBytes: Number(info.size),
  };
  const binding = createHash("sha256")
    .update(
      canonicalJson({ staging, fence, stopPointId, target, file, replica }),
    )
    .digest("hex");
  signal?.throwIfAborted();
  const evidenceId = await confirmReplicaEvidence(
    path + ".receipt.json",
    binding,
  );
  return { replica, evidenceId };
}

const replicaEvidence = z
  .object({ binding: z.string(), evidenceId: z.uuid() })
  .strict();
async function confirmReplicaEvidence(path: string, binding: string) {
  const read = async () => {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 1024)
      throw Error("Hyper-V replica receipt changed");
    const receipt = replicaEvidence.parse(
      JSON.parse(await readFile(path, "utf8")),
    );
    if (receipt.binding !== binding)
      throw Error("Hyper-V replica receipt does not match this operation");
    return receipt.evidenceId;
  };
  try {
    return await read();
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
  return read();
}
