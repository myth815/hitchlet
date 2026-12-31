import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  canonicalJson,
  CapturePlanSchema,
  sameVmAllocationOwner,
  tartCheckoutVerificationResultSchema,
  tartAllocationOwnerTuple,
  tartCheckoutCaptureResultSchema,
  tartCheckoutProbeWorkspaceMiB,
  tartCheckoutImageSchema,
  tartCheckoutSystemSchema,
  tartRuntimeActionIdentity,
  tartRuntimeActionRequestSchema,
  tartRuntimeActionResponseSchema,
  tartRuntimeActionSchema,
  tartRuntimeCheckoutSchema,
  tartRuntimeFactsRequestSchema,
  tartRuntimeFactsResponseSchema,
  type TartCheckoutCaptureResult,
  type TartCheckoutReleaseResult,
  type TartCheckoutVerificationResult,
  type TartAllocationIdentity,
  type TartRuntimeAction,
  type TartRuntimeCheckout,
  type TartRuntimeFacts,
  type TartInspection,
  type VmRetainedContentSelection,
} from "@hitchlet/contracts/internal";
import type { FileJournal } from "./journal.js";
import type { TartLocalDriver } from "./drivers/tart.js";
import type {
  TartCheckoutDisks,
  TartRetainedDisks,
} from "./drivers/tart-checkout-disks.js";
import {
  openTartReadonlyTar,
  RetainedMountCleanupUnconfirmed,
  type ReadonlyTar,
} from "./tart-retained-readonly.js";
import { VmRetainedContentSessions } from "./vm-retained-content-sessions.js";
import { assertCommandActive } from "./command-exec.js";
import {
  createVmRuntimeOperations,
  createVmRuntimeServer,
  type VmRuntimeServerConfig,
} from "./vm-server.js";

export type TartRuntimeServerConfig = VmRuntimeServerConfig;
type TartActions = Pick<
  TartLocalDriver,
  | "power"
  | "inspect"
  | "reconcile"
  | "bootstrapApply"
  | "destroy"
  | "revokeNetwork"
> &
  Partial<
    Pick<
      TartLocalDriver,
      "projectNetwork" | "captureCheckout" | "probeCheckout"
    >
  >;

type CaptureAction = Extract<TartRuntimeAction, { kind: "checkout.capture" }>;
type ReleaseAction = Extract<TartRuntimeAction, { kind: "checkout.release" }>;
type VerifyAction = Extract<TartRuntimeAction, { kind: "checkout.verify" }>;
type Image = z.infer<typeof tartCheckoutImageSchema>;
const retainedFilesSchema = z.strictObject({
  stopPointId: z.uuid(),
  system: tartCheckoutSystemSchema.optional(),
  workspaces: z.array(
    z.strictObject({
      slotId: z.string(),
      volumeId: z.uuid(),
      image: tartCheckoutImageSchema,
    }),
  ),
  state: tartCheckoutImageSchema.optional(),
});
const capturedRecordSchema = z.strictObject({
  action: tartRuntimeActionSchema,
  response: tartCheckoutCaptureResultSchema,
  files: retainedFilesSchema,
});
const openedCheckoutSchema = z.strictObject({
  checkout: tartRuntimeCheckoutSchema,
});

export function createTartRuntimeOperations(
  config: Pick<
    VmRuntimeServerConfig,
    "installationId" | "runtimeIdentityId" | "nativeRuntimeNamespaceId"
  >,
  driver: TartActions,
  journal: FileJournal,
  facts: (storagePath?: string) => Promise<TartRuntimeFacts>,
) {
  const checkouts = new TartLocalCheckouts(
    config.nativeRuntimeNamespaceId,
    driver,
    facts,
  );
  const operations = createVmRuntimeOperations(config, journal, {
    actionRequest: tartRuntimeActionRequestSchema,
    actionResponse: tartRuntimeActionResponseSchema,
    factsRequest: tartRuntimeFactsRequestSchema,
    factsResponse: tartRuntimeFactsResponseSchema,
    facts: ({ storagePath }) => facts(storagePath),
    identity: tartRuntimeActionIdentity,
    execute: async (action, controllerEpoch) => {
      switch (action.kind) {
        case "power":
          return driver.power(action.identity, action.target, action.action);
        case "inspect":
          return driver.inspect(action.identity);
        case "reconcile":
          return action.checkout
            ? checkouts.open(action.request, action.checkout)
            : driver.reconcile(action.request);
        case "checkout.capture":
          return checkouts.capture(action);
        case "checkout.release":
          return checkouts.release(action);
        case "checkout.verify":
          return checkouts.verify(action, controllerEpoch);
        case "checkout.restore":
          return {
            presence: "unknown" as const,
            identity: action.request.identity,
            reason: "tart_execution_checkpoint_quota_unverified",
          };
        case "bootstrap.apply":
          return driver.bootstrapApply(action.identity, action.request);
        case "network.project":
          if (!driver.projectNetwork) throw Error("guest_project_unavailable");
          return driver.projectNetwork(action.identity, action.request);
        case "network.revoke":
          return driver.revokeNetwork(
            action.identity,
            action.network,
            action.projectDisposition,
          );
        case "destroy":
          return driver.destroy(action.identity, action.projectDisposition);
      }
    },
  });
  const content = new VmRetainedContentSessions(async (selection, signal) => {
    if (
      selection.identity.installationId !== config.installationId ||
      selection.identity.runtimeIdentityId !== config.runtimeIdentityId
    )
      throw Error("tart_content_runtime_authority_changed");
    return checkouts.content(selection, signal);
  });
  return {
    ...operations,
    content: content.exchange.bind(content),
    closeContent: content.closeAll.bind(content),
  };
}

export function createTartRuntimeServer(
  config: TartRuntimeServerConfig,
  driver: TartActions,
  journal: FileJournal,
  facts: (storagePath?: string) => Promise<TartRuntimeFacts>,
) {
  return createVmRuntimeServer(
    config,
    "tart",
    createTartRuntimeOperations(config, driver, journal, facts),
  );
}

/** Stores only local native evidence. The controller owns version allocation, receipt publication and GC. */
class TartLocalCheckouts {
  private readonly activeContent = new Set<string>();
  private readonly activeRelease = new Set<string>();
  constructor(
    private readonly namespace: string,
    private readonly driver: TartActions,
    private readonly facts: (storagePath?: string) => Promise<TartRuntimeFacts>,
  ) {}

  async verify(
    action: VerifyAction,
    controllerEpoch: number,
  ): Promise<TartCheckoutVerificationResult> {
    const { challengeId, request, workspaceSlotCount } = action;
    const envelope = {
      kind: "checkout.verified" as const,
      identity: request.identity,
      challengeId,
    };
    const unavailable = (
      reason: Extract<
        TartCheckoutVerificationResult["result"],
        { status: "unknown" }
      >["reason"],
    ): TartCheckoutVerificationResult => ({
      ...envelope,
      result: { status: "unknown", reason },
    });
    if (!this.driver.probeCheckout || !this.driver.captureCheckout)
      return unavailable("tart_checkout_verification_unavailable");
    const facts = await this.facts(request.engineStorage?.path);
    const storage = facts.storageLocation;
    if (
      !storage ||
      !request.engineStorage ||
      storage.path !== request.engineStorage.path ||
      storage.kind !== request.engineStorage.kind ||
      storage.backingId !== request.engineStorage.backingId ||
      !facts.templates.some(
        ({ templateRef, artifactDigest }) =>
          artifactDigest === action.artifactDigest &&
          isDeepStrictEqual(templateRef, request.template),
      )
    )
      return unavailable("tart_checkout_verification_unavailable");
    const root = await this.store(facts);
    const key = digest(challengeId);
    const attempt = join(root, key + ".verify");
    const outcome = join(root, key + ".verified");
    const binding = { action, controllerEpoch, namespace: this.namespace };
    const previous = await readIfSealed(attempt);
    if (previous !== undefined) {
      if (!isDeepStrictEqual(previous, binding))
        return unavailable("tart_checkout_verification_unavailable");
      const settled = await readIfSealed(outcome);
      return settled === undefined
        ? unavailable("tart_checkout_observation_unverified")
        : tartCheckoutVerificationResultSchema.parse(settled);
    }

    if (!(await writeSealed(attempt, binding)))
      return unavailable("tart_checkout_observation_unverified");

    const vm = (stage: string): TartAllocationIdentity => ({
      ...request.identity,
      allocationId: evidenceId([binding, stage]),
      operationId: evidenceId([key, stage, "open"]),
      generation: 1,
      controlVersion: 1,
    });
    const retire = (
      identity: TartAllocationIdentity,
    ): TartAllocationIdentity => ({
      ...identity,
      operationId: evidenceId([identity.allocationId, "retire"]),
      controlVersion: 2,
    });
    const owned = new Map<string, TartAllocationIdentity>();
    const cleanup: TartInspection[] = [];
    const boot = async (
      identity: TartAllocationIdentity,
      disks: TartRuntimeCheckout,
    ) => {
      owned.set(identity.allocationId, retire(identity));
      const observed = await this.open({ ...request, identity }, disks);
      if (
        observed.presence !== "present" ||
        observed.state !== "running" ||
        !observed.ipAddress ||
        observed.network.status !==
          (request.network.mode === "trusted_nat"
            ? "not_enforced"
            : "policy_match") ||
        observed.network.revisionId !== request.network.revisionId ||
        observed.network.contractHash !== request.network.contractHash ||
        !isDeepStrictEqual(observed.resources, request.resources)
      )
        throw new Error("tart_checkout_qualification_activation_unverified");
      return observed;
    };
    const stop = async (
      identity: TartAllocationIdentity,
      requireReadback = true,
    ) => {
      const stopping = await this.driver.revokeNetwork(
        identity,
        request.network,
      );
      if (
        stopping.presence === "unknown" ||
        !sameVmAllocationOwner(stopping.identity, identity) ||
        (stopping.presence === "present" && stopping.state !== "stopped") ||
        (requireReadback &&
          request.network.mode === "isolated_vm" &&
          stopping.networkCleanupReceipt?.status !== "removed")
      )
        throw new Error("tart_checkout_qualification_stop_unverified");
      const absent = await this.driver.destroy(identity);
      if (
        absent.presence !== "absent" ||
        !sameVmAllocationOwner(absent.identity, identity)
      )
        throw new Error("tart_checkout_qualification_cleanup_unverified");
      cleanup.push(stopping, absent);
      owned.delete(identity.allocationId);
    };
    const fresh: TartRuntimeCheckout = {
      systemVersionId: evidenceId([key, "system"]),
      workspaces: Array.from({ length: workspaceSlotCount }, (_, index) => ({
        slotId: evidenceId([key, "slot", index]),
        versionId: evidenceId([key, "workspace", index]),
        source: {
          kind: "blank",
          bytes: tartCheckoutProbeWorkspaceMiB * 1024 * 1024,
        },
      })),
    };
    const donor = vm("save");
    const donorRetire = retire(donor);
    const capture: CaptureAction = {
      kind: "checkout.capture",
      identity: donorRetire,
      plan: {
        fence: {
          operationId: evidenceId([key, "save"]),
          ticketId: evidenceId([key, "ticket"]),
          leaseId: evidenceId([key, "lease"]),
          allocationId: donorRetire.allocationId,
          controlVersion: donorRetire.controlVersion,
          generation: donorRetire.generation,
        },
        checkoutId: evidenceId([key, "checkout"]),
        retainExecution: false,
        targets: [
          {
            slot: { kind: "system" },
            parentVersionId: fresh.systemVersionId,
            replicaId: evidenceId([key, "replica", "system"]),
          },
          ...fresh.workspaces.map(({ slotId, versionId }) => ({
            slot: { kind: "workspace" as const, slotId },
            parentVersionId: versionId,
            replicaId: evidenceId([key, "replica", slotId]),
          })),
        ],
      },
    };
    let observed:
      | Omit<
          Extract<
            TartCheckoutVerificationResult["result"],
            { status: "verified" }
          >,
          "cleanupEvidenceId" | "verifiedAtMs"
        >
      | undefined;
    try {
      const seeded = await boot(donor, fresh);
      const canary = randomUUID();
      const seed = randomUUID();
      const seededReadback = await this.driver.probeCheckout(donor, {
        key: canary,
        expected: null,
        write: seed,
      });
      const saved = await this.capture(capture);
      await stop(donorRetire);
      const address = (index: number) => {
        const { replicaId, locationRef } = saved.replicas[index]!;
        return { kind: "replica" as const, replicaId, locationRef };
      };
      const retained: TartRuntimeCheckout = {
        systemVersionId: evidenceId([key, "saved", "system"]),
        system: address(0),
        workspaces: fresh.workspaces.map(({ slotId }, index) => ({
          slotId,
          versionId: evidenceId([key, "saved", slotId]),
          source: address(index + 1),
        })),
      };
      const left = vm("retained");
      const retainedBranch = await boot(left, retained);
      const retainedReadback = await this.driver.probeCheckout(left, {
        key: canary,
        expected: seed,
        write: randomUUID(),
      });
      await stop(retire(left));

      // Use a protected workspace produced by the probe as a sealed template.
      // The other slot still opens through its retained replica address.
      const sealed = (
        await this.readCapture(root, captureKey(capture.plan.fence))
      ).files.workspaces[0];
      const composed: TartRuntimeCheckout = {
        ...retained,
        workspaces: retained.workspaces.map((slot) =>
          sealed?.slotId === slot.slotId
            ? {
                ...slot,
                source: {
                  kind: "sealed",
                  volumeId: sealed.volumeId,
                  image: sealed.image,
                },
              }
            : slot,
        ),
      };
      const right = vm("composed");
      const composedBranch = await boot(right, composed);
      const composedReadback = await this.driver.probeCheckout(right, {
        key: canary,
        expected: seed,
        write: randomUUID(),
      });
      await stop(retire(right));
      const readbacks = [seededReadback, retainedReadback, composedReadback];
      if (readbacks.some(({ canaryVerified }) => canaryVerified !== true))
        throw new Error("tart_checkout_qualification_canary_unverified");
      observed = {
        status: "verified",
        evidenceId: evidenceId([
          binding,
          saved.proof.stopPointId,
          saved.proof.disks,
        ]),
        workspaceSlotCount,
        networkMode: request.network.mode,
        storage,
        networkEvidenceId: evidenceId([
          seeded.network,
          retainedBranch.network,
          composedBranch.network,
        ]),
        capturePlan: capture.plan,
        stopped: saved.proof,
        restoredDisks: saved.proof.disks.map(
          ({ slot, replicaId, evidenceId: capturedEvidence }) => {
            const volumes =
              slot.kind === "workspace"
                ? readbacks.map(
                    ({ slots }) =>
                      slots.find(({ slotId }) => slotId === slot.slotId)
                        ?.volumeId,
                  )
                : [];
            if (
              slot.kind === "workspace" &&
              (!volumes[0] || volumes.some((id) => id !== volumes[0]))
            )
              throw new Error(
                "tart_checkout_qualification_volume_readback_changed",
              );
            return {
              replicaId,
              evidenceId: evidenceId([
                capturedEvidence,
                slot,
                readbacks.map(({ challenge }) => challenge),
                volumes,
                retainedBranch.network,
                composedBranch.network,
              ]),
            };
          },
        ),
      };
    } catch {
      // A failed probe supplies no capability. Still retire each exact VM below.
    }
    for (const identity of owned.values())
      await stop(identity, false).catch(() => {});
    if (owned.size > 0) return unavailable("tart_checkout_cleanup_unverified");
    const saved = await this.readCapture(
      root,
      captureKey(capture.plan.fence),
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const released = [];
    for (const { replicaId, locationRef } of saved?.response.replicas ?? []) {
      try {
        released.push(
          await this.releaseReplica(
            root,
            donorRetire,
            evidenceId([key, "release", replicaId]),
            capture.plan.fence,
            { replicaId, locationRef },
          ),
        );
      } catch {
        return unavailable("tart_checkout_cleanup_unverified");
      }
    }
    const result = observed
      ? {
          ...envelope,
          result: {
            ...observed,
            verifiedAtMs: Date.now(),
            cleanupEvidenceId: evidenceId([binding, cleanup, released]),
          },
        }
      : unavailable("tart_checkout_observation_unverified");
    await writeSealed(outcome, result);
    return result;
  }

  async open(
    request: Extract<TartRuntimeAction, { kind: "reconcile" }>["request"],
    checkout: TartRuntimeCheckout,
  ) {
    // Only the native isolation primitive is available until checkpoint storage
    // has a verified quota reservation. Prefer keeps the same cold disk set.
    if (checkout.execution?.mode === "require")
      return {
        presence: "unknown" as const,
        identity: request.identity,
        reason: "tart_execution_checkpoint_quota_unverified",
      };
    const root = await this.store();
    const owner = digest(tartAllocationOwnerTuple(request.identity));
    const ordered = {
      systemVersionId: checkout.systemVersionId,
      ...(checkout.system && { system: checkout.system }),
      workspaces: [...checkout.workspaces].sort((a, b) =>
        a.slotId.localeCompare(b.slotId),
      ),
    };
    const native = await this.sources(root, ordered);
    await writeSealed(join(root, owner + ".open"), ordered);
    const result = await this.driver.reconcile(request, native);
    if (result.presence === "present" && result.state === "running") {
      if (!isDeepStrictEqual(result.identity, request.identity))
        throw new Error("tart_checkout_activation_owner_changed");
      await writeSealed(join(root, owner + ".ready"), { checkout: ordered });
    }
    return result;
  }

  async capture(action: CaptureAction): Promise<TartCheckoutCaptureResult> {
    if (!this.driver.captureCheckout)
      throw new Error("tart_checkout_capture_unavailable");
    const root = await this.store();
    const { identity, plan, checkpointRegistration } = action;
    CapturePlanSchema.parse(plan);
    const key = captureKey(plan.fence);
    const owner = digest(tartAllocationOwnerTuple(identity));
    const { checkout: opened } = openedCheckoutSchema.parse(
      await readSealed(join(root, owner + ".ready")),
    );
    const parents = new Map(
      opened.workspaces.map(({ slotId, versionId }) => [slotId, versionId]),
    );
    const system = plan.targets.some(({ slot }) => slot.kind === "system");
    const slotIds = plan.targets.flatMap(({ slot }) =>
      slot.kind === "workspace" ? [slot.slotId] : [],
    );
    if (
      plan.targets.length === 0 ||
      Number(system) + slotIds.length !== plan.targets.length ||
      new Set(slotIds).size !== slotIds.length ||
      new Set(plan.targets.map(({ replicaId }) => replicaId)).size !==
        plan.targets.length ||
      plan.targets.some(
        ({ slot, parentVersionId }) =>
          parentVersionId !==
          (slot.kind === "system"
            ? opened.systemVersionId
            : parents.get(slot.slotId)),
      ) ||
      (plan.retainExecution &&
        (!plan.checkoutId || !system || slotIds.length !== parents.size)) ||
      (!plan.retainExecution && checkpointRegistration)
    )
      throw new Error("tart_checkout_capture_plan_mismatch");
    const frozen = await this.frozenCapture(root, key, action);
    const previous = await this.readCapture(root, key).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (previous) {
      if (!isDeepStrictEqual(previous.action, frozen))
        throw new Error("tart_checkout_capture_replay_changed");
      await protectedBytes(captureImages(previous.files));
    }

    const files = await this.driver.captureCheckout(
      identity,
      { system, workspaceSlotIds: slotIds, retainExecution: false },
      frozen.identity,
    );
    if (
      !!files.system !== system ||
      files.state !== undefined ||
      files.workspaces.length !== slotIds.length ||
      files.workspaces.some(({ slotId }) => !slotIds.includes(slotId))
    )
      throw new Error("tart_checkout_capture_closure_mismatch");
    const closure = captureImages(files);
    if (new Set(closure.map(({ path }) => dirname(path))).size !== 1)
      throw new Error("tart_checkout_capture_has_multiple_stop_roots");
    if (previous) {
      if (!isDeepStrictEqual(previous.files, files))
        throw new Error("tart_checkout_capture_replay_changed");
      return { ...previous.response, identity };
    }
    const { stopPointId } = files;
    const captured = await Promise.all(
      plan.targets.map(async (target, index) => {
        const images = imagesForSlot(files, target.slot);
        const { logicalBytes, chargedBytes } = await protectedBytes(images);
        const locationRef = this.location(key, index);
        return {
          disk: {
            ...target,
            stopPointId,
            logicalBytes,
            evidenceId: evidenceId([locationRef, stopPointId, images]),
          },
          replica: { replicaId: target.replicaId, locationRef, chargedBytes },
        };
      }),
    );

    const response = tartCheckoutCaptureResultSchema.parse({
      kind: "checkout.captured",
      identity: frozen.identity,
      capturedIdentity: frozen.identity,
      proof: {
        fence: plan.fence,
        stopPointId,
        disks: captured.map(({ disk }) => disk),
      },
      replicas: captured.map(({ replica }) => replica),
      ...(plan.retainExecution && {
        executionUnavailable: "checkpoint_unverified",
      }),
    });
    const receipt = { action: frozen, response, files };
    await writeSealed(join(root, key + ".capture"), receipt);
    return { ...response, identity };
  }

  private async frozenCapture(
    root: string,
    key: string,
    action: CaptureAction,
  ): Promise<CaptureAction> {
    const path = join(root, key + ".plan");
    const saved = await readSealed(path).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (saved === undefined) {
      if (action.plan.fence.controlVersion !== action.identity.controlVersion)
        throw new Error("tart_checkout_original_save_unverified");
      await writeSealed(path, action);
      return action;
    }
    const frozen = tartRuntimeActionSchema.parse(saved);
    if (
      frozen.kind !== "checkout.capture" ||
      !isDeepStrictEqual(frozen.plan, action.plan) ||
      !isDeepStrictEqual(
        frozen.checkpointRegistration,
        action.checkpointRegistration,
      ) ||
      !isDeepStrictEqual(
        tartAllocationOwnerTuple(frozen.identity),
        tartAllocationOwnerTuple(action.identity),
      ) ||
      frozen.identity.controlVersion !== action.plan.fence.controlVersion ||
      (frozen.identity.controlVersion === action.identity.controlVersion &&
        !isDeepStrictEqual(frozen.identity, action.identity))
    )
      throw new Error("tart_checkout_original_save_unverified");
    return frozen;
  }

  private async sources(
    root: string,
    checkout: TartRuntimeCheckout,
  ): Promise<TartCheckoutDisks> {
    const system =
      checkout.system?.kind === "sealed"
        ? checkout.system.files
        : checkout.system
          ? (await this.replica(root, checkout.system, "system")).files.system
          : undefined;
    const workspaces = await Promise.all(
      checkout.workspaces.map(async ({ slotId, source }) => {
        if (source.kind === "blank")
          return { slotId, blankBytes: source.bytes };
        if (source.kind === "sealed")
          return { slotId, volumeId: source.volumeId, image: source.image };
        const { files, slot } = await this.replica(root, source, "workspace");
        const stored =
          slot.kind === "workspace" &&
          files.workspaces.find((disk) => disk.slotId === slot.slotId);
        if (!stored) throw new Error("tart_checkout_replica_slot_unavailable");
        return { ...stored, slotId };
      }),
    );
    return {
      ...(system && { system }),
      workspaces,
    };
  }

  private async replica(
    root: string,
    ref: { replicaId: string; locationRef: string },
    kind: "system" | "workspace",
  ) {
    const { capture, slot, releasePath } = await this.findReplica(root, ref);
    if (slot.kind !== kind || (await readIfSealed(releasePath)) !== undefined)
      throw new Error("tart_checkout_replica_unavailable");
    return { files: capture.files, slot };
  }

  /** Exact retained replica lookup shares the original capture receipt, not a caller path. */
  async content(
    selection: VmRetainedContentSelection,
    signal: AbortSignal,
  ): Promise<ReadonlyTar> {
    // Retained content has a provider-neutral transport. Reapply the existing native
    // Tart location grammar before deriving the capture-registry filename.
    if (
      !/^tart-local:[0-9a-f-]{36}:[0-9a-f]{64}:[0-9]+$/u.test(
        selection.locationRef,
      )
    )
      throw Error("tart_checkout_content_location_invalid");
    const root = await this.store();
    const { capture, slot, releasePath } = await this.findReplica(
      root,
      selection,
    );
    const proof = capture.response.proof.disks.find(
      (d) => d.replicaId === selection.replicaId,
    );
    if (
      !proof ||
      !isDeepStrictEqual(
        capture.response.capturedIdentity,
        selection.identity,
      ) ||
      !isDeepStrictEqual(capture.response.proof.fence, selection.saveFence) ||
      capture.response.proof.stopPointId !== selection.stopPointId ||
      proof.evidenceId !== selection.evidenceId ||
      !isDeepStrictEqual(slot, selection.slot) ||
      (await readIfSealed(releasePath)) !== undefined ||
      this.activeContent.has(selection.replicaId) ||
      this.activeRelease.has(selection.replicaId)
    )
      throw Error("tart_checkout_content_authority_changed");
    this.activeContent.add(selection.replicaId);
    try {
      const retired = await this.driver.inspect(selection.identity);
      if (
        retired.presence !== "absent" ||
        !sameVmAllocationOwner(retired.identity, selection.identity) ||
        retired.identity.controlVersion < selection.identity.controlVersion
      )
        throw Error("tart_checkout_content_return_unverified");
      const images = imagesForSlot(capture.files, slot);
      await protectedBytes(images);
      const workspace =
        slot.kind === "workspace"
          ? capture.files.workspaces.find((d) => d.slotId === slot.slotId)
          : undefined;
      const image =
        slot.kind === "system"
          ? capture.files.system?.["disk.img"]
          : workspace?.image;
      if (!image) throw Error("tart_checkout_content_disk_unavailable");
      const mounted = await openTartReadonlyTar(
        image.path,
        workspace?.volumeId,
        signal,
      );
      return {
        chunks: mounted.chunks,
        close: async () => {
          await mounted.close();
          this.activeContent.delete(selection.replicaId);
        },
      };
    } catch (e) {
      if (e instanceof RetainedMountCleanupUnconfirmed)
        throw new RetainedMountCleanupUnconfirmed(async () => {
          await e.retry();
          this.activeContent.delete(selection.replicaId);
        }, e);
      this.activeContent.delete(selection.replicaId);
      throw e;
    }
  }

  private async findReplica(root: string, ref: ReleaseAction["replica"]) {
    const [, namespace, key, selector] = ref.locationRef.split(":");
    if (namespace !== this.namespace || !key || !selector)
      throw new Error("tart_checkout_replica_host_changed");
    const capture = await this.readCapture(root, key);
    const receipt = capture.response.replicas[Number(selector)];
    const proof = capture.response.proof.disks[Number(selector)];
    if (
      receipt?.replicaId !== ref.replicaId ||
      receipt.locationRef !== ref.locationRef ||
      proof?.replicaId !== ref.replicaId
    )
      throw new Error("tart_checkout_replica_binding_changed");
    return {
      capture,
      receipt,
      slot: proof.slot,
      releasePath: join(root, key + "." + selector + ".release"),
    };
  }

  async release(action: ReleaseAction): Promise<TartCheckoutReleaseResult> {
    const { identity, operationId, saveFence, replica } = action;
    const root = await this.store();
    if (
      this.activeContent.has(replica.replicaId) ||
      this.activeRelease.has(replica.replicaId)
    )
      throw Error("tart_checkout_replica_content_in_use");
    this.activeRelease.add(replica.replicaId);
    let receipt: TartCheckoutReleaseResult["replica"];
    try {
      receipt = await this.releaseReplica(
        root,
        identity,
        operationId,
        saveFence,
        replica,
      );
    } finally {
      this.activeRelease.delete(replica.replicaId);
    }
    return {
      kind: "checkout.released",
      identity,
      operationId,
      saveFence,
      replica: receipt,
      presence: "absent",
      evidenceId: evidenceId([
        this.namespace,
        identity,
        operationId,
        saveFence,
        replica,
      ]),
    };
  }

  /** The replica record supplies the original VM identity after the ticket has retired. */
  private async releaseReplica(
    root: string,
    original: TartAllocationIdentity,
    operationId: string,
    saveFence: ReleaseAction["saveFence"],
    replica: ReleaseAction["replica"],
  ): Promise<TartCheckoutReleaseResult["replica"]> {
    const { capture, receipt, slot, releasePath } = await this.findReplica(
      root,
      replica,
    );
    if (this.activeContent.has(replica.replicaId))
      throw Error("tart_checkout_replica_content_in_use");
    const owner = capture.response.identity;
    if (
      !isDeepStrictEqual(owner, original) ||
      !isDeepStrictEqual(capture.response.proof.fence, saveFence) ||
      capture.files.state ||
      capture.response.proof.nativeCheckpoint
    )
      throw new Error("tart_checkout_replica_release_authority_mismatch");
    const retired = await this.driver.inspect(owner);
    if (
      retired.presence !== "absent" ||
      !sameVmAllocationOwner(retired.identity, owner) ||
      retired.identity.controlVersion < owner.controlVersion
    )
      throw new Error("tart_checkout_replica_retirement_unverified");

    const images = imagesForSlot(capture.files, slot);
    const intent = { operationId, saveFence, replica };
    const previous = await readIfSealed(releasePath);
    if (previous === undefined) {
      await protectedBytes(images);
      await writeSealed(releasePath, intent);
    } else if (!isDeepStrictEqual(previous, intent)) {
      throw new Error("tart_checkout_replica_release_operation_changed");
    }
    for (const image of images) {
      assertCommandActive();
      await privateDirectory(dirname(image.path));
      const present = await protectedBytes([image]).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        },
      );
      if (present) await unlink(image.path);
    }
    for (const { path } of images) {
      const present = await lstat(path).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        },
      );
      if (present) throw new Error("tart_checkout_replica_absence_unverified");
    }
    const directory = await open(dirname(images[0]!.path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return receipt;
  }

  private async readCapture(root: string, key: string) {
    const entry = capturedRecordSchema.parse(
      await readSealed(join(root, key + ".capture")),
    );
    if (
      entry.action.kind !== "checkout.capture" ||
      captureKey(entry.action.plan.fence) !== key ||
      !isDeepStrictEqual(entry.response.identity, entry.action.identity) ||
      !isDeepStrictEqual(
        entry.response.capturedIdentity,
        entry.action.identity,
      ) ||
      !isDeepStrictEqual(entry.response.proof.fence, entry.action.plan.fence) ||
      entry.files.stopPointId !== entry.response.proof.stopPointId
    )
      throw new Error("tart_checkout_capture_registry_changed");
    return entry;
  }

  private location(key: string, index: number): string {
    return "tart-local:" + this.namespace + ":" + key + ":" + index;
  }

  private async store(observed?: TartRuntimeFacts): Promise<string> {
    const facts = observed ?? (await this.facts());
    const vmRoot = facts.storageRoot;
    if (
      facts.nativeRuntimeNamespaceId !== this.namespace ||
      !vmRoot ||
      !isAbsolute(vmRoot) ||
      basename(vmRoot) !== "vms"
    )
      throw new Error("tart_checkout_runtime_storage_unverified");
    const home = dirname(vmRoot);
    await privateDirectory(home);
    const root = join(home, ".hitchlet-checkout-runtime");
    await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await privateDirectory(root);
    return root;
  }
}

function captureImages(files: TartRetainedDisks): readonly Image[] {
  return [
    ...Object.values(files.system ?? {}),
    ...files.workspaces.map(({ image }) => image),
    ...(files.state ? [files.state] : []),
  ];
}

function imagesForSlot(
  files: TartRetainedDisks,
  slot: CaptureAction["plan"]["targets"][number]["slot"],
): readonly Image[] {
  if (slot.kind === "system" && files.system)
    return Object.values(files.system);
  if (slot.kind === "workspace") {
    const disk = files.workspaces.find(({ slotId }) => slotId === slot.slotId);
    if (disk) return [disk.image];
  }
  throw new Error("tart_checkout_capture_slot_unavailable");
}

/** The stopped driver publishes immutable APFS clones outside the writable VM.
 * Measure what APFS reports for the protected files, including shared blocks. */
async function protectedBytes(
  images: readonly Image[],
): Promise<{ logicalBytes: number; chargedBytes: number }> {
  let logical = 0n;
  let charged = 0n;
  for (const image of images) {
    const directory = dirname(image.path);
    await privateDirectory(directory);
    if (basename(dirname(directory)) !== ".hitchlet-tart-captures")
      throw new Error("tart_checkout_replica_outside_capture");
    const facts = await lstat(image.path, { bigint: true });
    if (
      !facts.isFile() ||
      facts.uid !== BigInt(process.getuid?.() ?? -1) ||
      facts.nlink !== 1n ||
      (facts.mode & 0o222n) !== 0n ||
      facts.size !== BigInt(image.bytes) ||
      facts.blocks < 0n
    )
      throw new Error("tart_checkout_replica_not_sealed");
    logical += facts.size;
    charged += facts.blocks * 512n;
  }
  if (
    logical > BigInt(Number.MAX_SAFE_INTEGER) ||
    charged > BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw new Error("tart_checkout_replica_size_overflow");
  return { logicalBytes: Number(logical), chargedBytes: Number(charged) };
}

async function privateDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  )
    throw new Error("tart_checkout_registry_directory_unverified");
}

async function readSealed(path: string): Promise<unknown> {
  const stat = await lstat(path);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o222) !== 0 ||
    stat.size > 1024 * 1024
  )
    throw new Error("tart_checkout_registry_entry_unverified");
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

async function readIfSealed(path: string): Promise<unknown | undefined> {
  return readSealed(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

/** Publish an immutable record without replacing another operation's evidence. */
async function writeSealed(path: string, value: unknown): Promise<boolean> {
  assertCommandActive();
  const pending = join(dirname(path), ".checkout-" + randomUUID());
  await writeFile(pending, canonicalJson(value), {
    flag: "wx",
    mode: 0o400,
    flush: true,
  });
  let created = true;
  try {
    await link(pending, path).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      if (!isDeepStrictEqual(await readSealed(path), value))
        throw new Error("tart_checkout_registry_binding_changed");
      created = false;
    });
  } finally {
    await unlink(pending);
  }
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return created;
}

function captureKey(fence: CaptureAction["plan"]["fence"]): string {
  return digest([fence.allocationId, fence.generation, fence.controlVersion]);
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function evidenceId(value: unknown): string {
  const hash = digest(value);
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "8" + hash.slice(13, 16),
    "8" + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
}
