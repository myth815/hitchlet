import { win32 } from "node:path";
import { z } from "zod";
import {
  VmNativeArchivePipeSchema,
  VmNativeArchiveDescriptionSchema,
  type HyperVLocalCheckoutReplica,
  type VmRuntimeExchangeResult,
} from "@hitchlet/contracts/internal";
import type { HyperVLocalDriver } from "./hyperv.js";
import { deferred, pinArchiveChain } from "./hyperv-retained-content.js";

import type { HyperVRegistryStage } from "./hyperv-registry-stage.js";
function compact(id: string) {
  return z.uuid().parse(id).replaceAll("-", "").toLowerCase();
}

// A native manifest carries the ordered physical closure. Its logical parent
// is independently bound to the original capture receipt, even on a cold node.
export function describeVhdxChain(
  replica: Pick<
    HyperVLocalCheckoutReplica,
    | "layers"
    | "locationRef"
    | "workspace"
    | "parentDigest"
    | "parentDataWriteGuid"
    | "digest"
    | "dataWriteGuid"
    | "sizeBytes"
  >,
  sizes: number[],
) {
  const { layers, workspace } = replica,
    head = layers.at(-1),
    parent = layers.at(-2);
  if (
    !head ||
    !parent ||
    layers.length > 256 ||
    sizes.length !== layers.length ||
    head.path !== replica.locationRef ||
    head.digest !== replica.digest ||
    head.dataWriteGuid !== replica.dataWriteGuid ||
    sizes.at(-1) !== replica.sizeBytes ||
    parent.digest !== replica.parentDigest ||
    parent.dataWriteGuid !== replica.parentDataWriteGuid
  )
    throw Error("Hyper-V chain receipt changed");
  let root = win32.dirname(head.path);
  for (const layer of layers) {
    if (
      !/^[A-Za-z]:\\/.test(layer.path) ||
      win32.normalize(layer.path) !== layer.path ||
      layer.path.includes(":", 2)
    )
      throw Error("Non-local VHDX");
    while (win32.relative(root, layer.path).startsWith("..")) {
      const next = win32.dirname(root);
      if (next === root) throw Error("Invalid root");
      root = next;
    }
  }
  const members = layers.map((layer, index) => {
    const relativePath = win32.relative(root, layer.path);
    if (
      !relativePath ||
      win32.isAbsolute(relativePath) ||
      relativePath.startsWith("..")
    )
      throw Error("Cross-volume VHDX requires separate roots");
    const suffix =
      workspace && index === layers.length - 1
        ? "-" + compact(workspace.diskId) + "-" + compact(workspace.partitionId)
        : "";
    const sizeBytes = z.number().int().positive().safe().parse(sizes[index]);
    return {
      name:
        "layer-" +
        String(index).padStart(4, "0") +
        "-" +
        compact(layer.dataWriteGuid) +
        suffix +
        ".vhdx",
      relativePath: relativePath.split(win32.sep).join("/"),
      fileSizeBytes: sizeBytes,
      offset: 0,
      sizeBytes,
      digest: layer.digest,
    };
  });
  return { root, format: "vhdx", members };
}

type Session = { abort: AbortController; done: Promise<void> };
export class HyperVArchiveSessions {
  private sessions = new Map<string, Session>();
  private closing = false;
  constructor(
    private driver: Pick<HyperVLocalDriver, "withRetainedReplica">,
    private current: { installationId: string; runtimeIdentityId: string },
    private stage: Pick<HyperVRegistryStage, "exchange">,
    private pin = pinArchiveChain,
  ) {}
  async exchange(input: unknown): Promise<VmRuntimeExchangeResult> {
    const parsed = VmNativeArchivePipeSchema.safeParse(input);
    if (!parsed.success) return { status: 400 };
    const req = parsed.data;
    if (req.kind === "close") {
      const session = this.sessions.get(req.readId);
      session?.abort.abort();
      try {
        await session?.done;
        return { status: 200, body: { closed: true } };
      } catch {
        return { status: 409 };
      }
    }
    if (req.kind !== "open")
      return this.closing ? { status: 409 } : this.stage.exchange(req);
    if (req.parentVersionIds.length !== 1) return { status: 400 };
    const { selection } = req,
      { identity, readId } = selection;
    if (
      this.closing ||
      identity.installationId !== this.current.installationId ||
      identity.runtimeIdentityId !== this.current.runtimeIdentityId ||
      this.sessions.has(readId)
    )
      return { status: 409 };
    const abort = new AbortController();
    const ready = deferred<VmRuntimeExchangeResult>();
    const release = deferred<void>();
    abort.signal.addEventListener("abort", () => release.resolve(), {
      once: true,
    });
    const done = Promise.resolve()
      .then(() =>
        this.driver.withRetainedReplica(
          selection,
          abort.signal,
          async ({ replica }) => {
            const held = await this.pin(replica, abort.signal);
            try {
              abort.signal.throwIfAborted();
              ready.resolve({
                status: 200,
                body: VmNativeArchiveDescriptionSchema.parse({
                  readId,
                  ...describeVhdxChain(replica, held.sizes),
                }),
              });
              await Promise.race([release.promise, held.exited]);
            } finally {
              await held.close();
            }
          },
          req.parentVersionIds[0],
        ),
      )
      .finally(() => {
        this.sessions.delete(readId);
        ready.resolve({ status: 409 });
      });
    this.sessions.set(readId, { abort, done });
    void done.catch(() => {});
    return ready.promise;
  }
  async closeAll() {
    this.closing = true;
    const entries = [...this.sessions.values()];
    for (const s of entries) s.abort.abort();
    await Promise.allSettled(entries.map((s) => s.done));
  }
}
