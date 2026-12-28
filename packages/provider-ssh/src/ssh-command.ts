import { createHash } from "node:crypto";
import type { Client } from "ssh2";

export interface CommandResult {
  readonly code: number | null;
  readonly output: string;
}

export function command(
  client: Client,
  program: string,
  input?: string,
  timeoutMs = 15_000,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("SSH command timed out")),
      timeoutMs,
    );
    client.exec(program, { pty: false }, (error, stream) => {
      if (error) {
        clearTimeout(timeout);
        reject(error);
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      stream.on("data", (data: Buffer) => {
        size += data.length;
        if (size > 32_768) {
          clearTimeout(timeout);
          stream.destroy();
          reject(new Error("SSH inventory output exceeded its limit"));
        } else chunks.push(data);
      });
      // Installation diagnostics may include native command output. Discard it instead of returning secrets.
      stream.stderr.resume();
      stream.once("error", (failure: Error) => {
        clearTimeout(timeout);
        reject(failure);
      });
      stream.once("close", (code: number | null) => {
        clearTimeout(timeout);
        resolve({ code, output: Buffer.concat(chunks).toString("utf8") });
      });
      stream.end(input);
    });
  });
}

export function fingerprint(value: Buffer): string {
  return (
    "SHA256:" +
    createHash("sha256").update(value).digest("base64").replace(/=+$/, "")
  );
}
