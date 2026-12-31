import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { open as openFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  canonicalJson,
  vmAllocationOwnerTuple,
  type HyperVLocalCheckoutReplica,
  type VmRetainedContentSelection,
  VmRetainedContentMetadataSchema,
  type VmRetainedContentMetadata,
  type VmRetainedContentQuery,
} from "@hitchlet/contracts/internal";
import { windowsPowerShell } from "../windows-powershell.js";
import {
  RetainedFilesystemUnsupported,
  type ReadonlyTar,
} from "../vm-retained-content-sessions.js";
import { RetainedScopedReadError } from "../retained-scoped-filesystem.js";
import type { HyperVLocalDriver } from "./hyperv.js";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";

type MountRequest = Readonly<{
  binding: string;
  stateDirectory: string;
  path: string;
  query?: VmRetainedContentQuery;
}> &
  Pick<HyperVLocalCheckoutReplica, "layers" | "workspace">;

const mountResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unsupported") }).strict(),
  z
    .object({
      kind: z.literal("read-error"),
      status: z.union([z.literal(404), z.literal(416)]),
      size: z.number().int().nonnegative().safe().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("scoped"),
      root: z.string(),
      metadata: VmRetainedContentMetadataSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("pinned"),
      sizes: z.array(z.number().int().positive().safe()),
    })
    .strict(),
  z
    .object({ kind: z.literal("mounted"), root: z.string(), index: z.string() })
    .strict(),
]);

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function observeChild(child: ChildProcess) {
  return new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
}

export async function openHyperVRetainedContent(
  driver: Pick<HyperVLocalDriver, "withRetainedReplica">,
  selection: VmRetainedContentSelection,
  signal: AbortSignal,
  query?: VmRetainedContentQuery,
): Promise<ReadonlyTar> {
  const opened = deferred<ReadonlyTar>();
  const release = deferred<void>();
  const cancel = () => release.resolve();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();

  const owned = driver.withRetainedReplica<void>(
    selection,
    signal,
    async (source) => {
      if (source.guestOs !== "windows" || process.platform !== "win32")
        throw new RetainedFilesystemUnsupported("native_content_unsupported");
      const binding = createHash("sha256")
        .update(
          canonicalJson({
            owner: vmAllocationOwnerTuple(selection.identity),
            operationId: selection.saveFence.operationId,
            evidenceId: selection.evidenceId,
            stopPointId: selection.stopPointId,
            replicaId: selection.replicaId,
          }),
        )
        .digest("hex");
      const mounted = await mountVolume(
        {
          binding,
          stateDirectory: source.mountStateDirectory,
          path: source.replica.locationRef,
          ...(query && { query }),
          layers: source.replica.layers,
          ...(source.replica.workspace && {
            workspace: source.replica.workspace,
          }),
        },
        signal,
      );
      try {
        signal.throwIfAborted();
        if (mounted.kind === "scoped") {
          if (!query || query.kind !== mounted.metadata.kind)
            throw Error("Hyper-V scoped receipt changed");
          const metadata = mounted.metadata;
          const raw =
            metadata.kind === "file" && query.kind === "file"
              ? await openHyperVScopedFile(
                  win32.join(mounted.root, ...query.path.split("/")),
                  metadata,
                  signal,
                )
              : undefined;
          async function* chunks() {
            try {
              if (raw) yield* raw.chunks;
            } finally {
              release.resolve();
              await owned;
            }
          }
          opened.resolve({
            metadata,
            chunks: chunks(),
            close() {
              release.resolve();
              return owned;
            },
          });
          try {
            await release.promise;
          } finally {
            await raw?.close();
          }
          return;
        }
        if (query) throw Error("Hyper-V scoped receipt missing");
        const tar = spawn(
          win32.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "tar.exe",
          ),
          [
            "-c",
            "-f",
            "-",
            "--format",
            "pax",
            "--no-recursion",
            "--no-acls",
            "--no-xattrs",
            "--null",
            "-C",
            mounted.root,
            "-T",
            mounted.index,
          ],
          { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
        );
        const exited = observeChild(tar);
        async function* chunks() {
          try {
            for await (const chunk of tar.stdout) {
              signal.throwIfAborted();
              yield Buffer.from(chunk);
            }
            if ((await exited) !== 0)
              throw Error("Hyper-V volume archive failed");
          } finally {
            release.resolve();
            await owned;
          }
        }
        opened.resolve({
          chunks: chunks(),
          close() {
            release.resolve();
            return owned;
          },
        });
        try {
          await release.promise;
        } finally {
          // The archive process must relinquish its file handles before unmounting.
          if (tar.exitCode === null) tar.kill();
          await exited;
        }
      } finally {
        await mounted.close();
      }
    },
  );
  void owned.then(
    () => signal.removeEventListener("abort", cancel),
    (error) => {
      signal.removeEventListener("abort", cancel);
      opened.reject(error);
    },
  );
  return opened.promise;
}

async function mountVolume(request: MountRequest, signal: AbortSignal) {
  const result = await openSealedChain(request, signal);
  if (result.kind !== "mounted" && result.kind !== "scoped") {
    await result.close();
    throw Error("Hyper-V mount required");
  }
  return result;
}

export async function pinArchiveChain(
  replica: Pick<
    HyperVLocalCheckoutReplica,
    "locationRef" | "layers" | "digest"
  >,
  signal: AbortSignal,
) {
  const result = await openSealedChain(
    {
      archive: true,
      path: replica.locationRef,
      layers: replica.layers,
      binding: replica.digest.slice(7),
      stateDirectory: "",
    },
    signal,
  );
  if (result.kind !== "pinned") {
    await result.close();
    throw Error("Hyper-V pin required");
  }
  return result;
}

async function openSealedChain(
  request: MountRequest & { archive?: true },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const child = spawn(
    windowsPowerShell(),
    hyperVPowerShellProgram(
      new URL("./hyperv-retained-content.ps1", import.meta.url),
    ),
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
  );
  const exited = observeChild(child);
  const stop = () => child.stdin.end();
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const reply = new Promise<string>((resolve, reject) => {
    lines.once("line", resolve);
    lines.once("error", reject);
    lines.once("close", () => reject(Error("Hyper-V volume mount failed")));
  });
  async function close() {
    stop();
    if ((await exited) !== 0) throw Error("Hyper-V volume unload unconfirmed");
  }

  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  else child.stdin.write(JSON.stringify(request) + "\n");
  try {
    const result = mountResult.parse(JSON.parse(await reply));
    signal.throwIfAborted();
    if (result.kind === "unsupported") {
      await close();
      throw new RetainedFilesystemUnsupported("native_content_unsupported");
    }
    if (result.kind === "pinned") return { ...result, close, exited };
    if (result.kind === "read-error") {
      await close();
      throw new RetainedScopedReadError(result.status, result.size);
    }
    if (request.archive) throw Error("Archive cannot mount disks");
    const job = win32.join(
      request.stateDirectory,
      "content-" + request.binding,
    );
    if (
      win32.normalize(result.root).toLowerCase() !==
        win32.join(job, "volume").toLowerCase() ||
      (result.kind === "mounted" &&
        win32.normalize(result.index).toLowerCase() !==
          win32.join(job, "entries").toLowerCase())
    )
      throw Error("Hyper-V volume mount identity changed");
    return { ...result, close };
  } catch (error) {
    stop();
    await exited;
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    lines.close();
  }
}

/** Windows PS7 has verified every descendant and holds the original NTFS volume
 * read-only. Read by exact byte position from that same mounted path.
 */
export async function openHyperVScopedFile(
  path: string,
  meta: Extract<VmRetainedContentMetadata, { kind: "file" }>,
  signal: AbortSignal,
) {
  const m = meta.metadata;
  if (
    m.contentType !== "application/octet-stream" ||
    m.contentLength === undefined
  )
    throw Error("Hyper-V file metadata incompatible");
  const handle = await openFile(path, "r");
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= handle.close());
  const start = m.contentRange?.start ?? 0,
    end = start + m.contentLength;
  try {
    const facts = await handle.stat();
    if (
      !facts.isFile() ||
      facts.size !== (m.contentRange?.totalBytes ?? m.contentLength) ||
      end > facts.size
    )
      throw Error("Hyper-V retained file identity changed");
  } catch (e) {
    await close();
    throw e;
  }
  const chunks = (async function* () {
    try {
      let position = start;
      while (position < end) {
        signal.throwIfAborted();
        const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end - position));
        const { bytesRead } = await handle.read(
          buffer,
          0,
          buffer.length,
          position,
        );
        if (!bytesRead) throw Error("Hyper-V retained file short read");
        position += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    } finally {
      await close();
    }
  })();
  return { chunks, close };
}
