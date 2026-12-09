import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { ToolPackIdSchema, toolPackMountPath } from "@hitchlet/contracts";
import {
  RuntimeToolPackKind,
  runtimeToolDigestSchema,
  type RuntimeToolPackAction,
} from "@hitchlet/contracts/internal";
import { z } from "zod";
import { RuntimeToolPacks, verifyImage } from "./tool-packs.js";

const invocation = z
  .object({
    action: z.enum(["prepare", "mount", "run", "deactivate", "unmount"]),
    tool: z
      .string()
      .max(180)
      .regex(/^[a-z][a-z0-9-]*(?:@[A-Za-z0-9._-]+)?$/u),
  })
  .strict();
const commandName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/u);
const launchPlan = z.record(
  ToolPackIdSchema,
  z
    .object({
      version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u),
      digest: runtimeToolDigestSchema,
      commands: z.record(commandName, commandName),
    })
    .strict(),
);
type Scope = Pick<
  RuntimeToolPackAction,
  | "installationId"
  | "runtimeIdentityId"
  | "nativeEngineId"
  | "allocationId"
  | "generation"
> & { containerId: string };

class ToolRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

async function optional<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

async function toolInUse(
  containerPid: number,
  mountPath: string,
): Promise<boolean> {
  const namespace = await readlink(`/proc/${containerPid}/ns/pid`);
  const belongsToTool = (value: string): boolean =>
    value === mountPath || value.startsWith(mountPath + "/");
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/u.test(pid)) continue;
    const proc = join("/proc", pid);
    if ((await optional(readlink(join(proc, "ns/pid")))) !== namespace)
      continue;
    const pointers = await Promise.all(
      ["exe", "cwd", "root"].map((name) =>
        optional(readlink(join(proc, name))),
      ),
    );
    if (
      pointers.some((target) => target !== undefined && belongsToTool(target))
    )
      return true;
    const mappings = await optional(readFile(join(proc, "maps"), "utf8"));
    if (
      mappings
        ?.split("\n")
        .some((line) => belongsToTool(line.match(/\s(\/.*)$/u)?.[1] ?? ""))
    )
      return true;
    const descriptors = join(proc, "fd");
    for (const fd of (await optional(readdir(descriptors))) ?? []) {
      const path = await optional(readlink(join(descriptors, fd)));
      if (path !== undefined && belongsToTool(path)) return true;
    }
  }
  if ((await readlink(`/proc/${containerPid}/ns/pid`)) !== namespace)
    throw new Error("Original PID namespace changed");
  return false;
}

/** Serves a private Unix socket for one prepared Linux Docker allocation. */
export function createLocalToolServer(
  runtime: Pick<RuntimeToolPacks, "execute">,
  config: {
    readonly scope: Scope;
    readonly packages: z.input<typeof launchPlan>;
    readonly images: string;
    readonly bin: string;
    readonly inspect: () => Promise<{
      readonly pid: number;
      readonly startedAt: string;
    }>;
  },
): Server {
  const packs = launchPlan.parse(config.packages);
  const published = Object.values(packs).flatMap((pack) =>
    Object.keys(pack.commands),
  );
  if (new Set(published).size !== published.length)
    throw new Error("Multiple tool packs claim the same command");
  let pending = Promise.resolve();

  async function apply(
    input: z.infer<typeof invocation>,
  ): Promise<{ mountPath?: string; command?: string }> {
    const [name, version] = input.tool.split("@");
    const toolId = ToolPackIdSchema.parse(name);
    const pack = Object.hasOwn(packs, toolId) ? packs[toolId] : undefined;
    if (!pack || (version !== undefined && version !== pack.version))
      throw new ToolRequestError("tool_not_granted", 404);
    const mountPath = toolPackMountPath(toolId);
    const entries = Object.entries(pack.commands).map(([alias, command]) => ({
      path: join(config.bin, alias),
      command: `${mountPath}/bin/${command}`,
      script: `#!/bin/sh\nexec "${mountPath}/bin/${command}" "$@"\n`,
    }));
    const scope = { ...config.scope, requestId: randomUUID(), toolId };

    if (input.action === "prepare") {
      try {
        await verifyImage(
          join(config.images, pack.digest.slice(7) + ".ext4"),
          pack.digest,
        );
      } catch {
        throw new ToolRequestError("tool_prepare_failed", 503);
      }
      return {};
    }
    if (input.action === "run") {
      const entry = entries[0];
      if (
        !entry ||
        (await optional(readFile(entry.path, "utf8"))) !== entry.script
      )
        throw new ToolRequestError("tool_not_active", 409);
      return { command: entry.command };
    }
    if (input.action === "mount") {
      try {
        await runtime.execute({
          ...scope,
          kind: RuntimeToolPackKind.Attach,
          digest: pack.digest,
        });
      } catch {
        throw new ToolRequestError("tool_mount_unconfirmed", 503);
      }
      const created: string[] = [];
      try {
        const owner = await config.inspect();
        // Tool shims only become visible after the declared programs exist in the workload.
        for (const entry of entries) {
          await access(
            `/proc/${owner.pid}/root${entry.command}`,
            constants.X_OK,
          );
        }
        const current = await config.inspect();
        if (owner.pid !== current.pid || owner.startedAt !== current.startedAt)
          throw new Error("Original container changed during tool activation");
        await mkdir(config.bin, { recursive: true, mode: 0o755 });
        for (const entry of entries) {
          const existing = await optional(readFile(entry.path, "utf8"));
          if (existing === entry.script) continue;
          if (existing !== undefined)
            throw new ToolRequestError("tool_command_conflict", 409);
          const temporary = join(config.bin, "." + randomUUID());
          try {
            await writeFile(temporary, entry.script, {
              flag: "wx",
              mode: 0o755,
            });
            await rename(temporary, entry.path);
            created.push(entry.path);
          } finally {
            await optional(unlink(temporary));
          }
        }
      } catch (error) {
        for (const path of created) await optional(unlink(path));
        if (error instanceof ToolRequestError) throw error;
        throw new ToolRequestError("tool_activation_unconfirmed", 503);
      }
      return { mountPath };
    }
    for (const entry of entries) {
      const existing = await optional(readFile(entry.path, "utf8"));
      if (existing === entry.script) await optional(unlink(entry.path));
    }
    if (input.action === "deactivate") return {};
    try {
      const before = await config.inspect();
      if (await toolInUse(before.pid, mountPath))
        throw new ToolRequestError("tool_busy", 409);
      const after = await config.inspect();
      if (before.pid !== after.pid || before.startedAt !== after.startedAt)
        throw new Error("Original container changed during busy check");
      await runtime.execute({ ...scope, kind: RuntimeToolPackKind.Detach });
    } catch (error) {
      if (error instanceof ToolRequestError) throw error;
      throw new ToolRequestError("unmount_unconfirmed", 503);
    }
    return {};
  }

  return createServer(async (request, response) => {
    const send = (status: number, value: object): void => {
      response.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(value));
    };
    if (request.method !== "POST" || request.url !== "/tool") {
      send(404, { error: "unknown_tool_route" });
      return;
    }
    let input;
    try {
      let body = "";
      for await (const bytes of request) {
        body += String(bytes);
        if (body.length > 8192) throw new Error("Request too large");
      }
      input = invocation.parse(JSON.parse(body));
    } catch {
      send(400, { error: "invalid_tool_request" });
      return;
    }
    const operation = pending.then(() => apply(input));
    pending = operation.then(
      () => undefined,
      () => undefined,
    );
    try {
      send(200, await operation);
    } catch (error) {
      if (error instanceof ToolRequestError)
        send(error.status, { error: error.code });
      else send(503, { error: "tool_operation_unconfirmed" });
    }
  });
}
