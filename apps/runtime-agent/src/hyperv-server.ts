import { z } from "zod";
import { lstat, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type HyperVCheckoutCaptureAction,
  type HyperVCheckoutCaptureResult,
  type HyperVCheckoutReplicaReleaseResult,
  type HyperVLocalCheckoutReplica,
  type HyperVRuntimeAction,
  type HyperVWorkspaceSeedResult,
  type HyperVInteractiveReceipt,
  hyperVRuntimeCredentialResponseSchema,
  type HyperVInspection,
  type HyperVConsoleResult,
  hyperVRuntimeActionRequestSchema,
  hyperVRuntimeActionResponseSchema,
  hyperVRuntimeConsoleResponseSchema,
  hyperVRuntimeCheckoutCaptureResponseSchema,
  hyperVRuntimeCheckoutReplicaReleaseResponseSchema,
  hyperVRuntimeWorkspaceSeedResponseSchema,
  hyperVRuntimeFactsRequestSchema,
  hyperVRuntimeFactsResponseSchema,
  hyperVActionIdentity,
} from "@hitchlet/contracts/internal";
import type {
  HyperVLocalDriver,
  HyperVPrepareCheckoutAccess,
  HyperVProvisionAttempt,
} from "./drivers/hyperv.js";
import {
  checkoutHandoff,
  protectReplica,
  sameNativePath,
  verifySealedReplica,
} from "./drivers/hyperv-checkout-replica.js";
import { hyperVPublicKeyFingerprint } from "./drivers/hyperv-guest.js";
import { openHyperVRetainedContent } from "./drivers/hyperv-retained-content.js";
import { VmRetainedContentSessions } from "./vm-retained-content-sessions.js";
import type { FileJournal } from "./journal.js";
import {
  currentCommandDeadlineMs,
  currentCommandSignal,
} from "./command-exec.js";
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
  Partial<
    Pick<
      HyperVLocalDriver,
      | "reconcileCheckout"
      | "captureStoppedCheckout"
      | "acceptCheckoutStorage"
      | "retireCheckout"
      | "prepareCheckoutWorkspaceSeed"
      | "releaseCheckoutReplica"
      | "withRetainedReplica"
    >
  >;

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
  prepareRetainedWindowsSystem?: HyperVPrepareCheckoutAccess,
) {
  const operations = createVmRuntimeOperations(config, journal, {
    actionRequest: hyperVRuntimeActionRequestSchema,
    actionResponse: z.union([
      hyperVRuntimeActionResponseSchema,
      hyperVRuntimeConsoleResponseSchema,
      hyperVRuntimeCredentialResponseSchema,
      hyperVRuntimeCheckoutCaptureResponseSchema,
      hyperVRuntimeWorkspaceSeedResponseSchema,
      hyperVRuntimeCheckoutReplicaReleaseResponseSchema,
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
      | HyperVWorkspaceSeedResult
      | HyperVCheckoutReplicaReleaseResult
    > => {
      if (action.kind === "checkout.capture")
        return captureCheckout(driver, action, signal);
      if (action.kind === "checkout.accept")
        return acceptCheckout(driver, action, signal);
      if (action.kind === "checkout.release")
        return releaseCheckoutReplica(driver, action, signal);
      if (action.kind === "checkout.seed") {
        if (!driver.prepareCheckoutWorkspaceSeed)
          throw Error("Hyper-V blank Workspace seed is unavailable");
        return {
          identity: action.identity,
          seed: await driver.prepareCheckoutWorkspaceSeed(
            action.identity,
            action.seed,
          ),
        };
      }
      const attempt: HyperVProvisionAttempt | undefined =
        "provisionAttemptId" in action && action.provisionAttemptId
          ? { id: action.provisionAttemptId, controllerEpoch, signal }
          : undefined;
      if (action.kind === "checkout.reconcile") {
        if (!driver.reconcileCheckout)
          throw Error("Hyper-V checkout provisioning is unavailable");
        const { request, provision } = action;
        const prepare = provision.retainedSystemAccess
          ? request.template.guestOs === "linux"
            ? confirmLinuxCheckoutSeed
            : prepareRetainedWindowsSystem
          : undefined;
        if (provision.retainedSystemAccess && !prepare)
          throw Error("Hyper-V retained system reauthorization is unavailable");
        return driver.reconcileCheckout(
          request,
          provision.volumes,
          attempt,
          prepare,
        );
      }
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
  const withRetainedReplica = driver.withRetainedReplica?.bind(driver);
  if (!withRetainedReplica) return operations;
  const content = new VmRetainedContentSessions(
    async (selection, signal, query) => {
      if (
        selection.identity.installationId !== config.installationId ||
        selection.identity.runtimeIdentityId !== config.runtimeIdentityId
      )
        throw Error("Hyper-V content identity mismatch");
      return openHyperVRetainedContent(
        { withRetainedReplica },
        selection,
        signal,
        query,
      );
    },
  );
  return {
    ...operations,
    content: content.exchange.bind(content),
    closeContent: content.closeAll.bind(content),
  };
}

export function createHyperVRuntimeServer(
  config: VmRuntimeServerConfig,
  driver: HyperVRuntimeDriver,
  journal: FileJournal,
  templates: () => Promise<
    import("@hitchlet/contracts/internal").HyperVTemplateProof[]
  > = async () => [],
  prepareRetainedWindowsSystem?: HyperVPrepareCheckoutAccess,
) {
  return createVmRuntimeServer(
    config,
    "hyperv",
    createHyperVRuntimeOperations(
      config,
      driver,
      journal,
      templates,
      prepareRetainedWindowsSystem,
    ),
  );
}

// The native configure readback supplies the key of this VM's NoCloud media.
// Guest readiness later authenticates the new keypair and proves disk writes.
const confirmLinuxCheckoutSeed: HyperVPrepareCheckoutAccess = async ({
  request,
  linuxHostPublicKey,
}) => {
  if (
    !request.linuxBootstrap ||
    !linuxHostPublicKey ||
    hyperVPublicKeyFingerprint(linuxHostPublicKey) ===
      request.linuxBootstrap.clientPublicKeyFingerprint
  )
    throw Error("Hyper-V retained Linux system has no new lease seed");
};

async function acceptCheckout(
  driver: HyperVRuntimeDriver,
  action: Extract<HyperVRuntimeAction, { kind: "checkout.accept" }>,
  requestSignal?: AbortSignal,
): Promise<HyperVInspection> {
  if (!driver.acceptCheckoutStorage || !driver.retireCheckout)
    throw Error("Hyper-V checkout acceptance is unavailable");
  const { identity, vmId, fence, receipt } = action;
  const signal = checkoutSignal(requestSignal);
  signal.throwIfAborted();
  await driver.acceptCheckoutStorage(identity, receipt, {
    fence,
    vmId,
    async verifyReplicas(staging, disks) {
      const directory = checkoutHandoff(staging.path, fence.operationId);
      for (const disk of disks) {
        const path = join(directory, `replica-${disk.replicaId}.vhdx`);
        await verifySealedReplica(path, disk, signal);
      }
    },
  });
  signal.throwIfAborted();
  const result = await driver.retireCheckout(identity, fence.operationId, vmId);
  return result.presence === "absent"
    ? { ...result, absentVmId: vmId }
    : result;
}

function checkoutSignal(requestSignal?: AbortSignal) {
  const signals: AbortSignal[] = [];
  const deadline = currentCommandDeadlineMs();
  if (deadline !== undefined) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error("vm_action_deadline_expired");
    signals.push(AbortSignal.timeout(Math.min(remaining, 2 ** 32 - 1)));
  }
  const commandSignal = currentCommandSignal();
  if (commandSignal) signals.push(commandSignal);
  if (requestSignal) signals.push(requestSignal);
  return AbortSignal.any(signals);
}

async function captureCheckout(
  driver: HyperVRuntimeDriver,
  action: HyperVCheckoutCaptureAction,
  requestSignal?: AbortSignal,
): Promise<HyperVCheckoutCaptureResult> {
  if (!driver.captureStoppedCheckout)
    throw Error("Hyper-V checkout capture is unavailable");
  const signal = checkoutSignal(requestSignal);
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

type CheckoutReplicaFiles = Parameters<
  NonNullable<HyperVRuntimeDriver["releaseCheckoutReplica"]>
>[2];
async function releaseCheckoutReplica(
  driver: HyperVRuntimeDriver,
  action: Extract<HyperVRuntimeAction, { kind: "checkout.release" }>,
  requestSignal?: AbortSignal,
): Promise<HyperVCheckoutReplicaReleaseResult> {
  if (!driver.releaseCheckoutReplica)
    throw Error("Hyper-V replica release is unavailable");
  const signal = checkoutSignal(requestSignal);
  const fileIdentity = (info: { dev: bigint; ino: bigint; mtimeNs: bigint }) =>
    `${info.dev}/${info.ino}/${info.mtimeNs}`;
  async function inspectFiles({
    staging,
    operationId,
    replicaId,
    file,
  }: Parameters<CheckoutReplicaFiles["identify"]>[0]) {
    const directory = checkoutHandoff(staging.path, operationId);
    if (!sameNativePath(directory, await realpath(directory)))
      throw Error("Hyper-V release directory changed");
    const source = join(directory, file.slotId + ".vhdx");
    if (!sameNativePath(source, resolve(file.path)))
      throw Error("Hyper-V release source changed");
    const names = [join(directory, `replica-${replicaId}.vhdx`), source];
    const present: {
      path: string;
      info: Awaited<ReturnType<typeof verifySealedReplica>>["info"];
    }[] = [];
    for (const path of names) {
      signal.throwIfAborted();
      try {
        const { info } = await verifySealedReplica(path, file, signal);
        present.push({ path, info });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (
      present.some(
        ({ info }) =>
          info.nlink !== BigInt(present.length) ||
          fileIdentity(info) !== fileIdentity(present[0]!.info),
      )
    )
      throw Error("Hyper-V release found an unowned link");
    return { names, present };
  }
  const proof = await driver.releaseCheckoutReplica(
    action.identity,
    action.grant,
    {
      async identify(scope) {
        const { present } = await inspectFiles(scope);
        if (present.length !== 2)
          throw Error("Hyper-V release has no complete handoff custody");
        return fileIdentity(present[0]!.info);
      },
      async erase(scope, expected, alreadyReleased) {
        const { names, present } = await inspectFiles(scope);
        if (
          present.length &&
          (alreadyReleased || fileIdentity(present[0]!.info) !== expected)
        )
          throw Error("Hyper-V released replica identity changed");
        for (const [index, { path }] of present.entries()) {
          signal.throwIfAborted();
          const current = await lstat(path, { bigint: true });
          if (
            fileIdentity(current) !== expected ||
            current.nlink !== BigInt(present.length - index)
          )
            throw Error("Hyper-V release link identity changed");
          await unlink(path);
        }
        for (const path of names) {
          try {
            await lstat(path);
            throw Error("Hyper-V replica absence unconfirmed");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      },
    },
  );
  return { identity: action.identity, proof };
}
