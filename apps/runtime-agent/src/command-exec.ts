import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerResponse } from "node:http";

const execute = promisify(execFile);
const commandScope = new AsyncLocalStorage<{
  deadlineMs?: number;
  signal?: AbortSignal | undefined;
  requestOwned?: true;
}>();
const COMMAND_TIMEOUT_MS = 5_000;

export class FixedCommandFailureError extends Error {
  constructor(
    readonly exitCode: number | string | undefined,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super("Fixed command failed");
    this.name = "FixedCommandFailureError";
  }
}

export class FixedCommandTimeoutError extends Error {
  readonly code = "FIXED_COMMAND_TIMEOUT";

  constructor(readonly stdout = "") {
    super("Fixed command timed out");
    this.name = "FixedCommandTimeoutError";
  }
}

export function isFixedCommandTimeout(
  error: unknown,
): error is FixedCommandTimeoutError {
  return error instanceof FixedCommandTimeoutError;
}

export function withCommandDeadline<T>(
  deadlineMs: number,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const parent = commandScope.getStore();
  return commandScope.run(
    {
      deadlineMs: Math.min(deadlineMs, parent?.deadlineMs ?? deadlineMs),
      ...(parent?.requestOwned && { requestOwned: true }),
      signal:
        parent?.signal && signal
          ? AbortSignal.any([parent.signal, signal])
          : (parent?.signal ?? signal),
    },
    work,
  );
}

export async function withToolRequestLifetime<T>(
  response: ServerResponse,
  work: () => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  response.once("close", cancel);
  if (response.destroyed) cancel();
  try {
    // A server accepted this request after the command that opened its socket.
    return await commandScope.run(
      { signal: controller.signal, requestOwned: true },
      work,
    );
  } finally {
    response.off("close", cancel);
  }
}

/** An interrupted operation's rollback receives its own bounded native calls. */
export function finishCommandCleanup<T>(work: () => Promise<T>): Promise<T> {
  return commandScope.exit(work);
}

export function currentCommandDeadlineMs(): number | undefined {
  return commandScope.getStore()?.deadlineMs;
}

export function assertCommandActive(): void {
  const scope = commandScope.getStore();
  if (
    scope?.signal?.aborted ||
    (scope?.deadlineMs !== undefined && scope.deadlineMs <= Date.now())
  )
    throw new FixedCommandTimeoutError();
}

/** The current caller controls I/O even when the request has no clock deadline. */
export function currentCommandSignal(): AbortSignal | undefined {
  assertCommandActive();
  const scope = commandScope.getStore();
  if (scope?.deadlineMs === undefined) return scope?.signal;
  const deadline = AbortSignal.timeout(
    Math.max(0, scope.deadlineMs - Date.now()),
  );
  return scope.signal ? AbortSignal.any([scope.signal, deadline]) : deadline;
}

/** Runs a fixed argv command with a hard kill and no command details in errors. */
export async function runFixedCommand(
  binary: string,
  args: readonly string[],
  options: Readonly<{
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
    timeoutMs?: number;
    captureStdoutOnTimeout?: boolean;
  }> = {},
): Promise<{ stdout: string; stderr: string }> {
  assertCommandActive();
  const scope = commandScope.getStore();
  const remaining =
    scope?.deadlineMs === undefined ? undefined : scope.deadlineMs - Date.now();
  const timeout = scope?.requestOwned
    ? remaining
    : Math.min(COMMAND_TIMEOUT_MS, remaining ?? COMMAND_TIMEOUT_MS);
  if (timeout !== undefined && timeout <= 0)
    throw new FixedCommandTimeoutError();

  const {
    timeoutMs: _timeoutMs,
    captureStdoutOnTimeout,
    ...processOptions
  } = options;
  try {
    return await execute(binary, [...args], {
      ...processOptions,
      maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
      ...(timeout !== undefined && { timeout }),
      killSignal: "SIGKILL",
      signal: scope?.signal,
    });
  } catch (error) {
    const commandError = error as {
      code?: number | string;
      killed?: boolean;
      signal?: NodeJS.Signals | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    if (
      commandError.code === "ETIMEDOUT" ||
      (commandError.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
        commandError.killed &&
        commandError.signal === "SIGKILL")
    )
      throw new FixedCommandTimeoutError(
        captureStdoutOnTimeout ? String(commandError.stdout ?? "") : "",
      );
    throw new FixedCommandFailureError(
      typeof commandError.code === "number" ||
      typeof commandError.code === "string"
        ? commandError.code
        : undefined,
      String(commandError.stdout ?? ""),
      String(commandError.stderr ?? ""),
    );
  }
}
