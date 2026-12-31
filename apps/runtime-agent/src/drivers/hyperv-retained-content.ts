import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  canonicalJson,
  vmAllocationOwnerTuple,
  type HyperVLocalCheckoutReplica,
  type VmRetainedContentSelection,
} from "@hitchlet/contracts/internal";
import { windowsPowerShell } from "../windows-powershell.js";
import {
  RetainedFilesystemUnsupported,
  type ReadonlyTar,
} from "../vm-retained-content-sessions.js";
import type { HyperVLocalDriver } from "./hyperv.js";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";

type MountRequest = Readonly<{
  binding: string;
  stateDirectory: string;
  path: string;
}> &
  Pick<HyperVLocalCheckoutReplica, "layers" | "workspace">;

const mountResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unsupported") }).strict(),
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
          layers: source.replica.layers,
          ...(source.replica.workspace && {
            workspace: source.replica.workspace,
          }),
        },
        signal,
      );
      try {
        signal.throwIfAborted();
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
  if (result.kind !== "mounted") {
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
    if (request.archive) throw Error("Archive cannot mount disks");
    const job = win32.join(
      request.stateDirectory,
      "content-" + request.binding,
    );
    if (
      win32.normalize(result.root).toLowerCase() !==
        win32.join(job, "volume").toLowerCase() ||
      win32.normalize(result.index).toLowerCase() !==
        win32.join(job, "entries").toLowerCase()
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
