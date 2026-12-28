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
  exchange?: (request: string) => Promise<string>,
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
      let awaitingRequest = exchange !== undefined;
      stream.on("data", (data: Buffer) => {
        size += data.length;
        if (size > 32_768) {
          clearTimeout(timeout);
          stream.destroy();
          reject(new Error("SSH inventory output exceeded its limit"));
        } else {
          chunks.push(data);
          if (exchange && awaitingRequest && data.includes(10)) {
            awaitingRequest = false;
            const line = Buffer.concat(chunks)
              .toString("utf8")
              .split("\n", 1)[0]!;
            chunks.length = 0;
            void exchange(line).then(
              (reply) => stream.end(reply + "\n"),
              (cause) => {
                clearTimeout(timeout);
                stream.destroy();
                reject(cause);
              },
            );
          }
        }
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
      if (!exchange) stream.end(input);
      else if (input) stream.write(input);
    });
  });
}

export function fingerprint(value: Buffer): string {
  return (
    "SHA256:" +
    createHash("sha256").update(value).digest("base64").replace(/=+$/, "")
  );
}
