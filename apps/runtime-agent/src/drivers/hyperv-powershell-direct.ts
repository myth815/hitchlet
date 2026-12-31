import { spawn } from "node:child_process";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";
import { isAbsolute } from "node:path";
import {
  hyperVGuestInteractiveRequestSchema,
  hyperVGuestInteractiveReceiptSchema,
  type HyperVGuestInteractiveRequest,
  hyperVGuestBootstrapRequestSchema,
  hyperVGuestBootstrapObservationSchema,
  type HyperVGuestBootstrapRequest,
  type VmAllocationIdentity,
} from "@hitchlet/contracts/internal";
import {
  hyperVPublicKeyFingerprint,
  type HyperVGuestBootstrapPort,
} from "./hyperv-guest.js";
import { windowsPowerShell } from "../windows-powershell.js";

export type HyperVGuestCommand =
  | Readonly<{
      mode: "inspect" | "apply" | "rekey";
      request: HyperVGuestBootstrapRequest;
      credentialFile: string;
      firstBoot?: true;
      budgetMs: number;
      expectedHostKeyFingerprint?: string;
      standbyHostKeyFingerprint?: string;
    }>
  | Readonly<{
      mode: "interactive.inspect" | "interactive.apply";
      request: HyperVGuestInteractiveRequest;
      password?: string;
      credentialFile: string;
      budgetMs: number;
    }>;
export type HyperVGuestRunner = (
  command: HyperVGuestCommand,
) => Promise<unknown>;

type GuestCredential = string | ((identity: VmAllocationIdentity) => string);

function credentialFor(
  credential: GuestCredential,
  identity: VmAllocationIdentity,
): string {
  const file =
    typeof credential === "string" ? credential : credential(identity);
  if (!isAbsolute(file))
    throw Error("Absolute guest credential reference required");
  return file;
}

/** A protected PSCredential is resolved on the host. Requests carry only its file reference. */
export function createPowerShellDirectBootstrap(options: {
  credentialFile: GuestCredential;
  run?: HyperVGuestRunner;
  now?: () => number;
}): HyperVGuestBootstrapPort {
  if (
    typeof options.credentialFile === "string" &&
    !isAbsolute(options.credentialFile)
  )
    throw Error("Absolute guest credential reference required");
  const now = options.now ?? Date.now;
  const run = options.run ?? runPowerShellDirectGuest;
  async function action(
    mode: "inspect" | "apply" | "rekey",
    raw: HyperVGuestBootstrapRequest,
    deadlineMs: number,
    expectedHostKeyFingerprint?: string,
    standbyHostKeyFingerprint?: string,
  ) {
    const request = hyperVGuestBootstrapRequestSchema.parse(raw);
    if (request.guestOs !== "windows" || request.architecture !== "amd64")
      throw Error("PowerShell Direct bootstrap supports Windows amd64 only");
    if (
      hyperVPublicKeyFingerprint(request.clientPublicKey) !==
      request.clientPublicKeyFingerprint
    )
      throw Error("Guest bootstrap client key mismatch");
    if (
      standbyHostKeyFingerprint !== undefined &&
      (typeof options.credentialFile !== "function" ||
        request.identity.purpose !== "tenant" ||
        request.account !== "workspace" ||
        request.toolDisk ||
        expectedHostKeyFingerprint !== undefined ||
        !/^SHA256:[A-Za-z0-9+/]{43}$/.test(standbyHostKeyFingerprint))
    )
      throw Error("Guest standby bootstrap identity mismatch");
    // The guest accepts at most 30 seconds per PowerShell Direct command.
    const budgetMs = Math.min(30_000, Math.floor(deadlineMs - now()));
    if (!Number.isSafeInteger(budgetMs) || budgetMs < 1)
      throw Error("Guest bootstrap deadline expired");
    const result = hyperVGuestBootstrapObservationSchema.parse(
      await run({
        mode,
        request,
        credentialFile: credentialFor(options.credentialFile, request.identity),
        ...(typeof options.credentialFile === "function"
          ? { firstBoot: true }
          : {}),
        budgetMs,
        ...(expectedHostKeyFingerprint ? { expectedHostKeyFingerprint } : {}),
        ...(standbyHostKeyFingerprint ? { standbyHostKeyFingerprint } : {}),
      }),
    );
    if (now() >= deadlineMs) throw Error("Guest bootstrap deadline expired");
    if (result.status === "applied") {
      const { clientPublicKey: _, ...expected } = request;
      for (const [key, value] of Object.entries(expected)) {
        if (
          JSON.stringify(result[key as keyof typeof result]) !==
          JSON.stringify(value)
        )
          throw Error("Guest bootstrap receipt identity mismatch");
      }
      const pinnedHost =
        expectedHostKeyFingerprint ?? standbyHostKeyFingerprint;
      if (
        hyperVPublicKeyFingerprint(result.hostPublicKey) !==
          result.hostKeyFingerprint ||
        (pinnedHost !== undefined && result.hostKeyFingerprint !== pinnedHost)
      )
        throw Error("Guest bootstrap host key mismatch");
    }
    return result;
  }
  return {
    inspect: (request, deadline, standbyHostKeyFingerprint) =>
      action(
        "inspect",
        request,
        deadline,
        undefined,
        standbyHostKeyFingerprint,
      ),
    apply: (
      request,
      deadline,
      expectedHostKeyFingerprint,
      standbyHostKeyFingerprint,
    ) =>
      action(
        "apply",
        request,
        deadline,
        expectedHostKeyFingerprint,
        standbyHostKeyFingerprint,
      ),
    ...(typeof options.credentialFile === "string" && {
      rekey: (request: HyperVGuestBootstrapRequest, deadline: number) =>
        action("rekey", request, deadline),
    }),
  };
}

/** Fixed asset, bounded output and process lifetime. Native errors are deliberately
 * not returned: PowerShell may include protected credential paths in diagnostics. */
export const runPowerShellDirectGuest: HyperVGuestRunner = (command) => {
  const file = new URL("./hyperv-powershell-direct.ps1", import.meta.url);
  return new Promise((resolve, reject) => {
    const child = spawn(windowsPowerShell(), hyperVPowerShellProgram(file), {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = Buffer.alloc(0),
      settled = false;
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      if (error) {
        child.kill();
        reject(error);
      } else resolve(value);
    };
    const timer = setTimeout(
      () => finish(Error("Guest bootstrap outcome unknown: timeout")),
      command.budgetMs,
    );
    child.on("error", () =>
      finish(Error("Guest bootstrap channel unavailable")),
    );
    child.stdin.on("error", () =>
      finish(Error("Guest bootstrap channel unavailable")),
    );
    child.stdout.on("data", (chunk: Buffer) => {
      if (output.length + chunk.length > 65536) {
        finish(Error("Guest bootstrap output limit"));
        return;
      }
      output = Buffer.concat([output, chunk]);
    });
    child.stderr.on("data", () => {});
    child.on("close", (code) => {
      if (code !== 0) {
        finish(Error("Guest bootstrap channel failed"));
        return;
      }
      try {
        finish(
          undefined,
          JSON.parse(output.toString("utf8").replace(/^\uFEFF/, "")),
        );
      } catch {
        finish(Error("Guest bootstrap response invalid"));
      }
    });
    child.stdin.end(JSON.stringify(command));
  });
};

/** Uses the existing bootstrap channel to configure only the existing clone account.
 * No account, host credential, group, network or template changes are performed. */
export function createPowerShellDirectInteractiveAccess(options: {
  credentialFile: GuestCredential;
  run?: HyperVGuestRunner;
  now?: () => number;
}): import("./hyperv-interactive.js").HyperVGuestInteractivePort {
  if (
    typeof options.credentialFile === "string" &&
    !isAbsolute(options.credentialFile)
  )
    throw Error("Absolute guest credential reference required");
  const now = options.now ?? Date.now,
    run = options.run ?? runPowerShellDirectGuest;
  async function action(
    mode: "interactive.inspect" | "interactive.apply",
    raw: HyperVGuestInteractiveRequest,
    deadline: number,
    password?: string,
  ) {
    const request = hyperVGuestInteractiveRequestSchema.parse(raw),
      budgetMs = Math.min(30000, Math.floor(deadline - now()));
    if (budgetMs < 1) throw Error("Interactive deadline expired");
    const result = hyperVGuestInteractiveReceiptSchema.parse(
      await run({
        mode,
        request,
        credentialFile: credentialFor(options.credentialFile, request.identity),
        budgetMs,
        ...(password === undefined ? {} : { password }),
      }),
    );
    if (now() >= deadline) throw Error("Interactive deadline expired");
    for (const [key, value] of Object.entries(request))
      if (
        JSON.stringify(result[key as keyof typeof result]) !==
        JSON.stringify(value)
      )
        throw Error("Interactive receipt mismatch");
    return result;
  }
  return {
    inspect: (r, d) => action("interactive.inspect", r, d),
    apply: (r, p, d) => action("interactive.apply", r, d, p),
  };
}
