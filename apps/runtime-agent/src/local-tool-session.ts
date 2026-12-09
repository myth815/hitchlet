import { createHash, randomUUID } from "node:crypto";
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
import { basename, dirname, join } from "node:path";
import {
  ToolPackIdSchema,
  ToolPackVersionSchema,
  toolPackMountPath,
} from "@hitchlet/contracts";
import {
  RuntimeToolPackKind,
  runtimeToolDigestSchema,
  toolReferenceSchema,
  type RuntimeToolPackAction,
  type RuntimeToolPackResult,
} from "@hitchlet/contracts/internal";
import { z } from "zod";
import { RuntimeToolPacks, verifyImage } from "./tool-packs.js";
import { FixedCommandFailureError, runFixedCommand } from "./command-exec.js";

const invocation = z
  .object({
    action: z.enum([
      "prepare",
      "mount",
      "run",
      "deactivate",
      "unmount",
      "ready",
    ]),
    tool: toolReferenceSchema,
  })
  .strict();
const commandName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/u);
const probeArguments = z.array(z.string().max(256)).max(16);
const toolRelease = z
  .object({
    version: ToolPackVersionSchema,
    digest: runtimeToolDigestSchema,
    commands: z.record(commandName, commandName),
    probe: z
      .union([probeArguments, z.record(commandName, probeArguments)])
      .optional(),
  })
  .strict()
  .refine(({ commands }) => Object.keys(commands).length > 0, {
    path: ["commands"],
    message: "Declare at least one executable",
  })
  .refine(
    ({ commands, probe }) => {
      if (!probe || Array.isArray(probe)) return true;
      const programs = new Set(Object.values(commands));
      return (
        Object.keys(probe).length === programs.size &&
        [...programs].every((program) => Object.hasOwn(probe, program))
      );
    },
    { path: ["probe"], message: "Declare a probe for every executable" },
  );
export const localToolLaunchPlanSchema = z.record(
  ToolPackIdSchema,
  z.union([
    toolRelease,
    z
      .object({
        defaultVersion: ToolPackVersionSchema,
        releases: z.array(toolRelease).min(1).max(20),
      })
      .strict(),
  ]),
);
export type LocalToolLaunchPlan = z.infer<typeof localToolLaunchPlanSchema>;
type AttachResult = Extract<
  RuntimeToolPackResult,
  { kind: RuntimeToolPackKind.Attach }
>;
type ExternalTool = { containerId: string; requestId: string; digest?: string };
type ToolReply = {
  mountPath?: string;
  command?: string;
  attachment?: AttachResult;
};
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
    // An interpreter may have loaded a script from the disk and closed it.
    const args = await optional(readFile(join(proc, "cmdline"), "utf8"));
    if (args?.split("\0").some(belongsToTool)) return true;
  }
  if ((await readlink(`/proc/${containerPid}/ns/pid`)) !== namespace)
    throw new Error("Original PID namespace changed");
  return false;
}

/** Checks release defaults and exclusive aliases after choosing the lease defaults. */
export function validateLocalToolLaunchPlan(
  raw: z.input<typeof localToolLaunchPlanSchema>,
): LocalToolLaunchPlan {
  const packs = localToolLaunchPlanSchema.parse(raw);
  const claims = new Set<string>();
  for (const [id, pack] of Object.entries(packs)) {
    const releases = "releases" in pack ? pack.releases : [pack];
    const defaultVersion =
      "releases" in pack ? pack.defaultVersion : pack.version;
    const versions = new Set(releases.map(({ version }) => version));
    if (versions.size !== releases.length || !versions.has(defaultVersion))
      throw new Error("Invalid release list or default for " + id);
    for (const release of releases) {
      for (const alias of Object.keys(release.commands)) {
        if (release.version !== defaultVersion) continue;
        if (claims.has(alias))
          throw new Error("Multiple tool packs claim the same command");
        claims.add(alias);
      }
    }
  }
  return packs;
}

/** Serves a private Unix socket for one prepared Linux Docker allocation. */
export function createLocalToolServer(
  runtime: Pick<RuntimeToolPacks, "execute">,
  config: {
    readonly scope: Scope | (() => Promise<Scope>);
    readonly packages: z.input<typeof localToolLaunchPlanSchema>;
    readonly images: string;
    readonly bin: string;
    readonly guestBin?: string;
    readonly guestCli?: string;
    readonly root?: string;
    readonly probe?: (
      containerId: string,
      path: string,
      args: readonly string[],
    ) => Promise<void>;
    readonly startup?: {
      readonly required: readonly string[];
      readonly confirm: (containerId: string) => Promise<void>;
      readonly verify: (
        containerId: string,
        toolId: string,
        version: string,
        digest: string,
      ) => Promise<boolean>;
    };
    readonly inspect: () => Promise<{
      readonly pid: number;
      readonly startedAt: string;
    }>;
  },
): Server & {
  mountForLease(tool: string, request: ExternalTool): Promise<AttachResult>;
  unmountForLease(tool: string, request: ExternalTool): Promise<void>;
  startupReady(containerId: string): Promise<boolean>;
  resolveRelease(tool: string): { version: string; digest: string } | null;
} {
  const packs = validateLocalToolLaunchPlan(config.packages);
  const guestBin = config.guestBin ?? "/run/hitchlet-tools/bin";
  const guestCli = config.guestCli ?? "/usr/local/bin/hitchlet";
  let pending = Promise.resolve();

  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const operation = pending.then(work);
    pending = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function locate(tool: string) {
    const [name, version] = tool.split("@");
    const toolId = ToolPackIdSchema.parse(name);
    const family = Object.hasOwn(packs, toolId) ? packs[toolId] : undefined;
    const versioned = family && "releases" in family ? family : undefined;
    const pack = versioned
      ? versioned.releases.find(
          (release) =>
            release.version === (version ?? versioned.defaultVersion),
        )
      : family && "version" in family
        ? family
        : undefined;
    if (!pack || (version !== undefined && version !== pack.version))
      throw new ToolRequestError("tool_not_granted", 404);
    return {
      toolId,
      pack,
      versioned,
      isDefault: pack.version === versioned?.defaultVersion,
    };
  }

  function activationPaths({
    toolId,
    pack,
    versioned,
    isDefault,
  }: ReturnType<typeof locate>) {
    const releaseVersion = versioned ? pack.version : undefined;
    const mountPath = toolPackMountPath(toolId, releaseVersion);
    const view =
      config.root && versioned
        ? join(guestBin, "..", "views", `${toolId}@${pack.version}`)
        : undefined;
    const publicRoot = view && isDefault ? toolPackMountPath(toolId) : view;
    const lockName =
      "." + createHash("sha256").update(mountPath).digest("hex") + ".lock";
    const lockPath = join(config.bin, lockName);
    const entries = Object.entries(pack.commands).flatMap(
      ([alias, command]) => {
        const names = versioned
          ? [`${alias}@${pack.version}`, ...(isDefault ? [alias] : [])]
          : [alias];
        const destinations = names.map((name) => ({
          path: join(config.bin, name),
          entry: `${guestBin}/${name}`,
        }));
        if (view && config.root)
          destinations.push({
            path: join(
              config.bin,
              "..",
              "views",
              `${toolId}@${pack.version}`,
              "bin",
              command,
            ),
            entry: `${view}/bin/${command}`,
          });
        const program = `${mountPath}/bin/${command}`;
        return destinations.map(({ path, entry }) => ({
          entry,
          path,
          command: program,
          script: `#!/bin/sh\nexec "${guestCli}" tool launch "${guestBin}/${lockName}" "${entry}" "${program}" -- "$@"\n`,
        }));
      },
    );
    return { releaseVersion, mountPath, publicRoot, lockPath, entries };
  }

  async function entryAvailable(entry: { path: string; script: string }) {
    return (
      (await optional(readFile(entry.path, "utf8"))) === entry.script &&
      (await access(entry.path, constants.X_OK).then(
        () => true,
        () => false,
      ))
    );
  }

  async function verifyStartup(containerId: string): Promise<boolean> {
    if (!config.startup) return false;
    for (const tool of config.startup.required) {
      const release = locate(tool);
      const { toolId, pack } = release;
      const { entries } = activationPaths(release);
      if (entries.length === 0) return false;
      for (const entry of entries) {
        if (!(await entryAvailable(entry))) return false;
      }
      if (
        !(await config.startup.verify(
          containerId,
          toolId,
          pack.version,
          pack.digest,
        ))
      )
        return false;
    }
    return true;
  }

  async function apply(
    input: z.infer<typeof invocation>,
    external?: ExternalTool,
  ): Promise<ToolReply> {
    const lease =
      typeof config.scope === "function" ? await config.scope() : config.scope;
    if (external && external.containerId !== lease.containerId)
      throw new ToolRequestError("tool_not_granted", 404);
    if (input.action === "ready") {
      if (!config.startup || input.tool !== "hitchlet")
        throw new ToolRequestError("unknown_tool_route", 404);
      if (!(await verifyStartup(lease.containerId)))
        throw new ToolRequestError("tool_not_active", 409);
      await config.startup.confirm(lease.containerId);
      return {};
    }
    const { toolId, pack, versioned, isDefault } = locate(input.tool);
    if (external?.digest !== undefined && external.digest !== pack.digest)
      throw new ToolRequestError("tool_not_granted", 404);
    const { releaseVersion, mountPath, publicRoot, lockPath, entries } =
      activationPaths({ toolId, pack, versioned, isDefault });
    const scope = {
      ...lease,
      requestId: external?.requestId ?? randomUUID(),
      toolId,
      ...(releaseVersion === undefined ? {} : { version: releaseVersion }),
    };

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
      if (!entry || !(await entryAvailable(entry)))
        throw new ToolRequestError("tool_not_active", 409);
      return { command: entry.entry };
    }
    if (input.action === "mount") {
      let attachment: AttachResult;
      try {
        const result = await runtime.execute({
          ...scope,
          kind: RuntimeToolPackKind.Attach,
          digest: pack.digest,
        });
        if (result.kind !== RuntimeToolPackKind.Attach)
          throw new Error("Unexpected mount receipt");
        attachment = result;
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
        if (pack.probe !== undefined) {
          const programs = new Set(entries.map(({ command }) => command));
          if (programs.size === 0 || !config.probe)
            throw new Error("Missing tool execution probe");
          try {
            for (const program of programs) {
              const args = Array.isArray(pack.probe)
                ? pack.probe
                : pack.probe[basename(program)];
              if (!args) throw new Error("Missing executable probe");
              await config.probe(lease.containerId, program, args);
            }
          } catch {
            throw new ToolRequestError("tool_execution_unconfirmed", 409);
          }
        }
        const current = await config.inspect();
        if (owner.pid !== current.pid || owner.startedAt !== current.startedAt)
          throw new Error("Original container changed during tool activation");
        await mkdir(config.bin, { recursive: true, mode: 0o755 });
        try {
          await writeFile(lockPath, "", { flag: "wx", mode: 0o444 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        for (const entry of new Map(
          entries.map((entry) => [entry.path, entry]),
        ).values()) {
          const existing = await optional(readFile(entry.path, "utf8"));
          if (existing === entry.script) continue;
          if (existing !== undefined)
            throw new ToolRequestError("tool_command_conflict", 409);
          const directory = dirname(entry.path);
          await mkdir(directory, { recursive: true, mode: 0o755 });
          const temporary = join(directory, "." + randomUUID());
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
        if (attachment.created) {
          try {
            const owner = await config.inspect();
            if (!(await toolInUse(owner.pid, mountPath))) {
              await runtime.execute({
                ...scope,
                requestId: randomUUID(),
                kind: RuntimeToolPackKind.Detach,
              });
            }
          } catch {
            // A live or unconfirmed binding remains available for normal unmount.
          }
        }
        if (error instanceof ToolRequestError) throw error;
        throw new ToolRequestError("tool_activation_unconfirmed", 503);
      }
      return { mountPath: publicRoot ?? mountPath, attachment };
    }
    for (const entry of entries) {
      const existing = await optional(readFile(entry.path, "utf8"));
      if (existing === entry.script) await optional(unlink(entry.path));
    }
    if (input.action === "deactivate") return {};
    try {
      const before = await config.inspect();
      if ((await optional(readFile(lockPath))) !== undefined) {
        try {
          await runFixedCommand("flock", [
            "--exclusive",
            "--nonblock",
            "--conflict-exit-code",
            "75",
            lockPath,
            "/bin/true",
          ]);
        } catch (error) {
          if (
            error instanceof FixedCommandFailureError &&
            error.exitCode === 75
          )
            throw new ToolRequestError("tool_busy", 409);
          throw error;
        }
      }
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

  const server = createServer(async (request, response) => {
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
    try {
      const { attachment: _attachment, ...reply } = await serialized(() =>
        apply(input),
      );
      send(200, reply);
    } catch (error) {
      if (error instanceof ToolRequestError)
        send(error.status, { error: error.code });
      else send(503, { error: "tool_operation_unconfirmed" });
    }
  });
  return Object.assign(server, {
    mountForLease: (tool: string, request: ExternalTool) =>
      serialized(async () => {
        const { attachment, mountPath } = await apply(
          { action: "mount", tool },
          request,
        );
        if (!attachment || mountPath !== toolPackMountPath(tool))
          throw new Error(
            "Missing managed tool mount or default command directory",
          );
        return attachment;
      }),
    unmountForLease: (tool: string, request: ExternalTool) =>
      serialized(async () => {
        await apply({ action: "unmount", tool }, request);
      }),
    startupReady: (containerId: string) =>
      serialized(() => verifyStartup(containerId)),
    resolveRelease: (tool: string) => {
      if (!Object.hasOwn(packs, tool)) return null;
      const { pack } = locate(tool);
      return { version: pack.version, digest: pack.digest };
    },
  });
}
