import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  VM_RUNTIME_REQUEST_BYTES,
  VM_RUNTIME_RESPONSE_BYTES,
  VmRuntimePipeRequestSchema,
  type VmRuntimeExchangeResult,
} from "@hitchlet/contracts/internal";

/** Runs the native driver using private pipes owned by the device service. */
export async function serveVmRuntimeStdio(
  operations: {
    facts(input: unknown): Promise<VmRuntimeExchangeResult>;
    action(input: unknown): Promise<VmRuntimeExchangeResult>;
    content?(input: unknown): Promise<VmRuntimeExchangeResult>;
    closeContent?(): Promise<void>;
    archive?(input: unknown): Promise<VmRuntimeExchangeResult>;
    closeArchive?(): Promise<void>;
  },
  nativeRuntimeNamespaceId: string,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  onInputClosed?: () => void,
): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  let streamFailure: unknown;
  try {
    for await (const line of lines) {
      if (Buffer.byteLength(line) > VM_RUNTIME_REQUEST_BYTES + 256)
        throw new Error("VM runtime request too large");
      const frame = VmRuntimePipeRequestSchema.parse(JSON.parse(line));
      const { id, operation, request } = frame;
      const reply = async () => {
        const result =
          frame.nativeRuntimeNamespaceId === nativeRuntimeNamespaceId
            ? await (operation === "content"
                ? (operations.content?.(request) ??
                  Promise.resolve({ status: 422 }))
                : operation === "archive"
                  ? (operations.archive?.(request) ??
                    Promise.resolve({ status: 422 }))
                  : operations[operation](request))
            : { status: 409 };
        const serialized = JSON.stringify({ id, ...result });
        const receipt =
          Buffer.byteLength(serialized) < VM_RUNTIME_RESPONSE_BYTES
            ? serialized
            : JSON.stringify({ id, status: 413 });
        await new Promise<void>((resolve, reject) =>
          output.write(receipt + "\n", (error) =>
            error ? reject(error) : resolve(),
          ),
        );
      };
      const task = reply()
        .catch((error: unknown) => {
          streamFailure ??= error;
          lines.close();
          input.destroy();
        })
        .finally(() => pending.delete(task));
      pending.add(task);
    }
  } finally {
    lines.close();
    onInputClosed?.();
    await operations.closeContent?.();
    await operations.closeArchive?.();
    await Promise.all(pending);
  }
  if (streamFailure) throw streamFailure;
}
