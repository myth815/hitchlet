import {
  VmRetainedContentPipeSchema,
  vmRetainedContentChunkBytes,
  type VmRetainedContentSelection,
  type VmRetainedContentQuery,
  type VmRuntimeExchangeResult,
} from "@hitchlet/contracts/internal";
import {
  RetainedFilesystemUnsupported,
  RetainedMountCleanupUnconfirmed,
  type ReadonlyTar,
} from "./tart-retained-readonly.js";

import { RetainedScopedReadError } from "./retained-scoped-filesystem.js";

export { RetainedFilesystemUnsupported, RetainedMountCleanupUnconfirmed };
export type { ReadonlyTar };

type Mounted = ReadonlyTar;
interface Session {
  selection: VmRetainedContentSelection;
  abort: AbortController;
  opening: Promise<Mounted>;
  pending: Buffer;
  reading?: Promise<VmRuntimeExchangeResult>;
  closing?: Promise<void>;
}
/** Private pipe stream state, tied to one read id and its immutable provider selection. */
export class VmRetainedContentSessions {
  private readonly sessions = new Map<string, Session>();
  constructor(
    private readonly open: (
      selection: VmRetainedContentSelection,
      signal: AbortSignal,
      query?: VmRetainedContentQuery,
    ) => Promise<Mounted>,
  ) {}
  async exchange(raw: unknown): Promise<VmRuntimeExchangeResult> {
    const parsed = VmRetainedContentPipeSchema.safeParse(raw);
    if (!parsed.success) return { status: 400 };
    const request = parsed.data;
    if (request.kind === "open") {
      const { selection } = request,
        id = selection.readId;
      if (this.sessions.has(id)) return { status: 409 };
      const abort = new AbortController(),
        entry: Session = {
          selection,
          abort,
          opening: Promise.resolve().then(() =>
            this.open(selection, abort.signal, request.query),
          ),
          pending: Buffer.alloc(0),
        };
      this.sessions.set(id, entry);
      try {
        const mounted = await entry.opening;
        if (request.query && !mounted.metadata) {
          try {
            await this.closeEntry(id, entry);
            return { status: 422 };
          } catch {
            return { status: 409 };
          } // retain exact mount ownership for close retry
        }
        if (abort.signal.aborted) return { status: 409 };
        return {
          status: 200,
          body: {
            readId: id,
            ...(mounted.metadata && { metadata: mounted.metadata }),
          },
        };
      } catch (e) {
        if (!(e instanceof RetainedMountCleanupUnconfirmed))
          this.sessions.delete(id);
        return {
          status:
            e instanceof RetainedScopedReadError
              ? e.status
              : e instanceof RetainedFilesystemUnsupported
                ? 422
                : 409,
          ...(e instanceof RetainedScopedReadError &&
            e.size !== undefined && { body: { size: e.size } }),
        };
      }
    }
    const entry = this.sessions.get(request.readId);
    if (!entry)
      return request.kind === "close"
        ? { status: 200, body: { closed: true } }
        : { status: 404 };
    if (request.kind === "close") {
      try {
        await this.closeEntry(request.readId, entry);
        return { status: 200, body: { closed: true } };
      } catch {
        return { status: 409 };
      }
    }
    if (entry.reading || entry.abort.signal.aborted) return { status: 409 };
    const read = async (): Promise<VmRuntimeExchangeResult> => {
      const mounted = await entry.opening;
      while (!entry.pending.length) {
        if (entry.abort.signal.aborted) return { status: 409 };
        const next = await mounted.chunks.next();
        if (next.done) {
          await this.closeEntry(request.readId, entry);
          return { status: 200, body: { done: true } };
        }
        entry.pending = next.value;
      }
      const chunk = entry.pending.subarray(0, vmRetainedContentChunkBytes);
      entry.pending = entry.pending.subarray(chunk.length);
      return {
        status: 200,
        body: { done: false, data: chunk.toString("base64") },
      };
    };
    entry.reading = read();
    try {
      return await entry.reading;
    } catch {
      await this.closeEntry(request.readId, entry).catch(() => undefined);
      return { status: 409 };
    } finally {
      delete entry.reading;
    }
  }
  private closeEntry(id: string, entry: Session): Promise<void> {
    if (entry.closing) return entry.closing;
    entry.abort.abort();
    entry.closing = (async () => {
      const mounted = await entry.opening.catch(async (e: unknown) => {
        if (e instanceof RetainedMountCleanupUnconfirmed) await e.retry();
        return undefined;
      });
      await mounted?.close();
      this.sessions.delete(id);
    })().catch((e) => {
      delete entry.closing;
      throw e;
    });
    return entry.closing;
  }
  async closeAll(): Promise<void> {
    await Promise.allSettled(
      [...this.sessions].map(([id, e]) => this.closeEntry(id, e)),
    );
    const results = await Promise.allSettled(
      [...this.sessions].map(([id, e]) => this.closeEntry(id, e)),
    );
    if (results.some((r) => r.status === "rejected"))
      throw new Error("vm_retained_content_shutdown_cleanup_unconfirmed");
  }
}
