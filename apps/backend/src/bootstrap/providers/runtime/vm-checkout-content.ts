import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { z } from "zod";
import {
  VmRetainedContentSelectionSchema,
  type VmRetainedContentSelection,
  type CheckoutOperationFence,
  type VmAllocationIdentity,
} from "@hitchlet/contracts/internal";
import {CheckoutContentProviderUnsupported,CheckoutContentSourceOffline} from "./checkout-content-selection.js";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type {
  CheckoutContentPort,
  StorageContentSource,
} from "@hitchlet/sqlite/checkout-storage";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import { CheckoutTarReader } from "./checkout-content-tar.js";
import {
  createCheckoutFilesystemContent,
  type CheckoutFilesystemView,
} from "./checkout-filesystem-content.js";

interface ContentScope {
  readonly backendKind: string;
  readonly enrollmentId: string;
  readonly nativeRuntimeNamespaceId: string;
  readonly original: VmAllocationIdentity;
  readonly saveFence: CheckoutOperationFence;
  readonly stopPointId: string;
  readonly evidence: unknown;
}
interface ContentAuthority {
  contentScope(
    owner: string,
    versionId: string,
    replicaId: string,
    locationRef: string,
    evidenceJson: string,
  ): Promise<ContentScope | undefined>;
}
type ContentChannels = Pick<DeviceChannels, "openStream" | "commandState">;
type NativeView = {
  enrollmentId: string;
  namespace: string;
  backend: "tart"|"hyperv";
  selection: VmRetainedContentSelection;
};
const unsupported = (reason: string) =>
  new CheckoutContentProviderUnsupported(reason);
const unavailable = (reason: string) =>
  new CheckoutStorageError("storage_unavailable", reason);
const evidenceSchema = z
  .object({
    evidenceId: z.uuid(),
    releaseAuthority: z.object({ backendKind: z.string() }).passthrough(),
  })
  .passthrough();
const headerSchema = z.object({ status: z.number().int() }).strict();
const terminalSchema = z
  .object({ closed: z.boolean(), complete: z.boolean() })
  .strict();

/** One framing reader; no request offsets or guest paths are sent to the VM host. */
class Frames {
  private readonly iterator: AsyncIterator<Buffer>;
  private bytes = Buffer.alloc(0);
  private tail: Promise<unknown> = Promise.resolve();
  constructor(stream: Duplex) {
    this.iterator = stream.iterator({
      destroyOnReturn: false,
    }) as AsyncIterator<Buffer>;
  }
  private async read(size: number): Promise<Buffer> {
    while (this.bytes.length < size) {
      const next = await this.iterator.next();
      if (next.done) throw unavailable("vm_content_stream_truncated");
      this.bytes = Buffer.concat([this.bytes, next.value]);
    }
    const result = this.bytes.subarray(0, size);
    this.bytes = this.bytes.subarray(size);
    return result;
  }
  next(): Promise<{ kind: number; bytes: Buffer }> {
    const next = this.tail.then(async () => {
      const header = await this.read(5),
        size = header.readUInt32BE(1);
      if (size > 1024 * 1024) throw unavailable("vm_content_frame_too_large");
      return { kind: header[0]!, bytes: await this.read(size) };
    });
    this.tail = next.catch(() => undefined);
    return next;
  }
}
function deferred<Value>() {
  let resolve!: (value: Value | PromiseLike<Value>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Value>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}
const write = (stream: Duplex, bytes: Buffer) =>
  new Promise<void>((resolve, reject) =>
    stream.write(bytes, (e) => (e ? reject(e) : resolve())),
  );

/** Retained native TAR stream, with an explicit confirmed cleanup fence even for partial file reads. */
async function openNative(
  channels: ContentChannels,
  view: NativeView,
): Promise<CheckoutFilesystemView> {
  const command = view.backend + ".content",
    state = channels.commandState(view.enrollmentId, [command]);
  if (state === "driver_unavailable")
    throw unsupported("vm_content_native_driver_unavailable");
  if (state !== "ready") throw new CheckoutContentSourceOffline("vm_content_device_offline");
  const ready = deferred<CheckoutFilesystemView>(),
    abort = new AbortController();
  let established = false;
  const task = channels.openStream(
    view.enrollmentId,
    (id) => ({ type: command, id }),
    abort.signal,
    async (stream) => {
      const frames = new Frames(stream),
        done = deferred<void>();
      void done.promise.catch(() => undefined);
      let terminal = false,
        cancelling = false,
        closing: Promise<void> | undefined,
        bodyOpened = false;
      const fail = (error: unknown) => {
        done.reject(error);
        if (!established) ready.reject(error);
      };
      const onClose = () => {
        if (!terminal) fail(unavailable("vm_content_cleanup_unconfirmed"));
      };
      stream.once("close", onClose);
      stream.once("error", onClose);
      const finish = (
        frame: { kind: number; bytes: Buffer },
        full: boolean,
      ) => {
        if (frame.kind !== 2) throw unavailable("vm_content_terminal_missing");
        const receipt = terminalSchema.parse(
          JSON.parse(frame.bytes.toString("utf8")),
        );
        terminal = true;
        if (!receipt.closed || (full && !receipt.complete)) {
          const error = unavailable("vm_content_cleanup_or_read_unconfirmed");
          done.reject(error);
          throw error;
        }
        done.resolve(undefined);
      };
      const close = () =>
        (closing ??= (async () => {
          if (terminal) return done.promise;
          cancelling = true;
          try {
            await write(stream, Buffer.from("cancel")).catch(() => undefined);
            while (!terminal) {
              const frame = await frames.next();
              if (frame.kind === 2) {
                finish(frame, false);
                break;
              }
              if (frame.kind !== 1)
                throw unavailable("vm_content_unexpected_frame");
            }
          } catch (e) {
            if (terminal) return done.promise;
            fail(e);
            throw e;
          }
          await done.promise;
        })());
      try {
        await write(
          stream,
          Buffer.from(
            JSON.stringify({
              nativeRuntimeNamespaceId: view.namespace,
              request: view.selection,
            }),
          ),
        );
        const first = await frames.next();
        if (first.kind !== 0) throw unavailable("vm_content_receipt_missing");
        const { status } = headerSchema.parse(
          JSON.parse(first.bytes.toString("utf8")),
        );
        if (status !== 200) {
          const last = await frames.next();
          finish(last, false);
          throw status === 422
            ? unsupported("vm_content_guest_filesystem_unsupported")
            : unavailable("vm_content_native_selection_unavailable");
        }
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              if (cancelling) return;
              const frame = await frames.next();
              if (cancelling) {
                if (frame.kind === 2) finish(frame, false);
                return;
              }
              if (frame.kind === 1) controller.enqueue(frame.bytes);
              else {
                finish(frame, true);
                controller.close();
              }
            } catch (e) {
              fail(e);
              controller.error(e);
            }
          },
          async cancel() {
            await close();
          },
        });
        established = true;
        ready.resolve({
          async entries() {
            if (bodyOpened)
              throw unavailable("vm_content_stream_already_opened");
            bodyOpened = true;
            return new CheckoutTarReader(body).entries();
          },
          close,
        });
        await done.promise;
      } catch (e) {
        if (!established) ready.reject(e);
        throw e;
      } finally {
        stream.removeListener("close", onClose);
        stream.removeListener("error", onClose);
      }
    },
    false,
    AbortSignal.timeout(60_000),
  );
  void task.catch((e) => {
    if (!established) ready.reject(e instanceof Error&&e.message==="Device channel is offline"?new CheckoutContentSourceOffline("vm_content_device_offline"):e);
  });
  return ready.promise;
}

/** Provider-neutral file/read/export surface uses only the same current native owner and stop-point receipt. */
export function createVmCheckoutContent(
  authority: ContentAuthority,
  channels: ContentChannels,
): CheckoutContentPort {
  return createCheckoutFilesystemContent<NativeView>({
    async resolve(owner, versionId, sources: readonly StorageContentSource[]) {
      const source = sources.find(
        (s) => s.version.view.versionId === versionId,
      );
      if (!source) throw unavailable("checkout_version_unavailable");
      const slot =
        source.version.view.kind === "system"
          ? { kind: "system" as const }
          : { kind: "workspace" as const, slotId: source.version.view.slotId };
      for (const r of source.replicas) {
        if (r.kind !== "local" || r.version_id !== versionId) continue;
        const decoded=JSON.parse(r.evidence_json);
        const evidence=evidenceSchema.safeParse(decoded);
        const looksVm=decoded?.releaseAuthority?.backendKind==="tart"||decoded?.releaseAuthority?.backendKind==="hyperv"||r.location_ref.startsWith("tart-local:")||r.location_ref.startsWith("hyperv-local:")||/^[a-z]:[\\/]/iu.test(r.location_ref)||!!decoded?.nativeReceipt||!!decoded?.nativeRuntimeNamespaceId;
        if(!evidence.success){
          if(looksVm)throw unavailable("vm_content_replica_evidence_invalid");
          continue;
        }
        const backend=evidence.data.releaseAuthority.backendKind;
        if(backend!=="tart"&&backend!=="hyperv"){if(looksVm)throw unavailable("vm_content_replica_evidence_invalid");continue;}
        const scope = await authority.contentScope(
          owner,
          versionId,
          r.id,
          r.location_ref,
          r.evidence_json,
        );
        if (!scope || scope.backendKind !== backend)
          throw unavailable("vm_content_authority_changed");
        const selection = VmRetainedContentSelectionSchema.parse({
          readId: randomUUID(),
          identity: scope.original,
          saveFence: scope.saveFence,
          replicaId: r.id,
          locationRef: r.location_ref,
          stopPointId: scope.stopPointId,
          evidenceId: evidence.data.evidenceId,
          slot,
        });
        return {
          backend,
          namespace: scope.nativeRuntimeNamespaceId,
          enrollmentId: scope.enrollmentId,
          selection,
        };
      }
      throw unsupported("vm_content_native_replica_unsupported");
    },
    open: (view) => openNative(channels, view),
  });
}
