import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { basename, dirname, join } from "node:path";
import {
  ToolPackIdSchema,
  ToolPackVersionSchema,
  ToolPackOciSourceSchema,
  toolPackMountPath,
  type ToolPackActivation,
  type StartupToolReceipt,
} from "@hitchlet/contracts";
import {
  RuntimeToolPackKind,
  runtimeToolDigestSchema,
  toolReferenceSchema,
  type RuntimeToolPackAction,
  type RuntimeToolPackResult,
} from "@hitchlet/contracts/internal";
import { z } from "zod";
import {
  assertCommandActive,
  finishCommandCleanup,
  FixedCommandFailureError,
  runFixedCommand,
  withToolRequestLifetime,
} from "./command-exec.js";

/** Narrow port from a local tool session to the executor that owns native attachment. */
export type ToolPackExecutor = {
  execute(action: RuntimeToolPackAction): Promise<RuntimeToolPackResult>;
};

const invocation = z
  .object({
    action: z.enum([
      "prepare",
      "mount",
      "run",
      "env",
      "deactivate",
      "unmount",
      "ready",
    ]),
    tool: toolReferenceSchema,
  })
  .strict();
const commandName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/u);
const probeArguments = z.array(z.string().max(256)).max(16);
const localToolRelease = z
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
const registryToolRelease = z
  .object({
    version: ToolPackVersionSchema,
    digest: runtimeToolDigestSchema,
    source: ToolPackOciSourceSchema,
  })
  .strict();
const toolRelease = z.union([localToolRelease, registryToolRelease]);
export type RegistryToolRelease = z.infer<typeof registryToolRelease>;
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
  environment?: Record<string, string>;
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

export class ToolRequestError extends Error {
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

/** Removes temporary publication files left in this allocation by an interrupted Agent. */
export async function clearStagedToolEntries(bin: string): Promise<void> {
  for (const entry of (await optional(readdir(bin, { withFileTypes: true }))) ??
    []) {
    if (
      /^\.(?:(?:probe|entry)-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(
        entry.name,
      )
    )
      await optional(unlink(join(bin, entry.name)));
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
      if (!("commands" in release)) continue;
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
  runtime: ToolPackExecutor,
  config: {
    readonly scope: Scope | (() => Promise<Scope>);
    readonly packages: z.input<typeof localToolLaunchPlanSchema>;
    readonly prepareImage: (
      digest: string,
      source?: RegistryToolRelease["source"],
    ) => Promise<void>;
    readonly pinImage?: (digest: string) => Promise<() => void>;
    readonly loadActivation?: (
      release: RegistryToolRelease,
      fetch: boolean,
    ) => Promise<ToolPackActivation | undefined>;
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
  recoverEntries(): Promise<void>;
  startupReady(containerId: string): Promise<StartupToolReceipt[] | null>;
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

  function activationPaths(
    { toolId, pack, versioned, isDefault }: ReturnType<typeof locate>,
    activation?: ToolPackActivation,
  ) {
    const releaseVersion = versioned ? pack.version : undefined;
    const mountPath = toolPackMountPath(toolId, releaseVersion);
    const view =
      config.root && versioned
        ? join(guestBin, "..", "views", `${toolId}@${pack.version}`)
        : undefined;
    const publicRoot = view && isDefault ? toolPackMountPath(toolId) : view;
    const stateName =
      "." + createHash("sha256").update(mountPath).digest("hex");
    const lockName = stateName + ".lock";
    const lockPath = join(config.bin, lockName);
    const gate = {
      path: join(config.bin, stateName + ".active"),
      entry: guestBin + "/" + stateName + ".active",
    };
    const withdrawal = join(config.bin, stateName + ".withdrawing");
    const environment = Object.fromEntries(
      Object.entries(activation?.environment ?? {}).map(([name, path]) => [
        name,
        path === "." ? mountPath : mountPath + "/" + path,
      ]),
    );
    const preamble = Object.entries(environment)
      .map(([name, value]) => `export ${name}='${value}'\n`)
      .join("");
    const scriptFor = (entry: string, program: string) =>
      `#!/bin/sh\n${preamble}exec "${guestCli}" tool launch "${guestBin}/${lockName}" "${entry}" "${program}" -- "$@"\n`;
    const commands =
      "commands" in pack
        ? Object.entries(pack.commands).map(([alias, name]) => ({
            alias,
            name,
            probe:
              pack.probe &&
              (Array.isArray(pack.probe) ? pack.probe : pack.probe[name]),
          }))
        : Object.entries(activation?.commands ?? {}).map(
            ([alias, command]) => ({
              alias,
              name: basename(command.path),
              probe: command.probe,
            }),
          );
    const entries = commands.flatMap(({ alias, name: command, probe }) => {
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
        alias,
        entry,
        path,
        probe,
        command: program,
        script: scriptFor(gate.entry, program),
        previousScript: scriptFor(entry, program),
      }));
    });
    const defaultEntry = activation
      ? entries.find(({ alias }) => alias === activation.defaultCommand)
      : entries[0];
    return {
      releaseVersion,
      mountPath,
      publicRoot,
      lockPath,
      gate,
      withdrawal,
      entries,
      defaultEntry,
      environment,
      scriptFor,
    };
  }

  async function entryAvailable(
    entry: {
      path: string;
      script: string;
      previousScript?: string | undefined;
    },
    previousOnly: boolean,
  ) {
    const script = await optional(readFile(entry.path, "utf8"));
    return (
      script !== undefined &&
      (script === entry.previousScript ||
        (!previousOnly && script === entry.script)) &&
      (await access(entry.path, constants.X_OK).then(
        () => true,
        () => false,
      ))
    );
  }

  type EntryPlan = ReturnType<typeof activationPaths>;
  const publicationRecord = z.tuple([
    z.string().regex(/^[a-f0-9]{64}$/u),
    z.number().int().positive(),
    z.string().min(1),
  ]);

  function recordFor(
    containerId: string,
    owner: { pid: number; startedAt: string },
  ): string {
    return JSON.stringify([containerId, owner.pid, owner.startedAt]);
  }

  async function entriesActive(
    plan: EntryPlan,
    expected?: string,
  ): Promise<boolean> {
    if (!plan.entries.length) return false;
    if ((await optional(readFile(plan.withdrawal, "utf8"))) !== undefined)
      return false;
    const record = await optional(readFile(plan.gate.path, "utf8"));
    if (record && record !== expected) {
      if (expected !== undefined) return false;
      try {
        publicationRecord.parse(JSON.parse(record));
      } catch {
        return false;
      }
    }
    for (const entry of plan.entries)
      if (!(await entryAvailable(entry, record === undefined))) return false;
    return true;
  }

  async function removePublishedEntries(plan: EntryPlan): Promise<void> {
    for (const { path, script, previousScript } of plan.entries) {
      const existing = await optional(readFile(path, "utf8"));
      if (existing === script || existing === previousScript)
        await optional(unlink(path));
    }
  }

  async function withdrawEntries(plan: EntryPlan): Promise<void> {
    await mkdir(config.bin, { recursive: true, mode: 0o755 });
    try {
      await rename(plan.gate.path, plan.withdrawal);
    } catch (error) {
      if (!missing(error)) throw error;
      try {
        await writeFile(plan.withdrawal, "", { flag: "wx", mode: 0o444 });
      } catch (writeError) {
        if ((writeError as NodeJS.ErrnoException).code !== "EEXIST")
          throw writeError;
      }
    }
    await removePublishedEntries(plan);
    await optional(unlink(plan.withdrawal));
  }

  async function publishEntry(
    path: string,
    script: string,
    mode: number,
  ): Promise<void> {
    const temporary = join(config.bin, ".entry-" + randomUUID());
    try {
      await writeFile(temporary, script, { flag: "wx", mode });
      assertCommandActive();
      await rename(temporary, path);
    } finally {
      await optional(unlink(temporary));
    }
  }

  async function recoverEntries(expected?: string): Promise<void> {
    for (const [id, family] of Object.entries(packs)) {
      for (const pack of "releases" in family ? family.releases : [family]) {
        let activation: ToolPackActivation | undefined;
        if ("source" in pack) {
          try {
            activation = await config.loadActivation?.(pack, false);
          } catch {
            process.stderr.write(
              "A Docker tool activation record could not be recovered\n",
            );
          }
        }
        const plan = activationPaths(
          locate(id + "@" + pack.version),
          activation,
        );
        if (
          (expected !== undefined &&
            (await optional(readFile(plan.gate.path, "utf8"))) !== expected) ||
          !(await entriesActive(plan, expected))
        ) {
          await optional(unlink(plan.gate.path));
          await removePublishedEntries(plan);
          await optional(unlink(plan.withdrawal));
        }
      }
    }
  }

  async function verifyStartup(
    containerId: string,
    expected?: string,
  ): Promise<StartupToolReceipt[] | null> {
    if (!config.startup) return null;
    if (!config.startup.required.length) return [];
    const verified = new Map<string, StartupToolReceipt>();
    expected ??= recordFor(containerId, await config.inspect());
    for (const tool of config.startup.required) {
      const release = locate(tool);
      const { toolId, pack } = release;
      const activation =
        "source" in pack
          ? await config.loadActivation?.(pack, false)
          : undefined;
      if (
        !(await entriesActive(activationPaths(release, activation), expected))
      )
        return null;
      if (
        !(await config.startup.verify(
          containerId,
          toolId,
          pack.version,
          pack.digest,
        ))
      )
        return null;
      verified.set(toolId + "@" + pack.version, {
        toolId,
        version: pack.version,
        digest: pack.digest,
        ...("source" in pack
          ? { manifestDigest: pack.source.manifestDigest }
          : {}),
      });
    }
    return [...verified.values()];
  }

  async function apply(
    input: z.infer<typeof invocation>,
    external?: ExternalTool,
  ): Promise<ToolReply> {
    assertCommandActive();
    const lease =
      typeof config.scope === "function" ? await config.scope() : config.scope;
    if (external && external.containerId !== lease.containerId)
      throw new ToolRequestError("tool_not_granted", 404);
    if (input.action === "ready") {
      if (!config.startup || input.tool !== "hitchlet")
        throw new ToolRequestError("unknown_tool_route", 404);
      const expected = recordFor(lease.containerId, await config.inspect());
      await recoverEntries(expected);
      if ((await verifyStartup(lease.containerId, expected)) === null)
        throw new ToolRequestError("tool_not_active", 409);
      assertCommandActive();
      await config.startup.confirm(lease.containerId);
      return {};
    }
    const release = locate(input.tool);
    const { pack } = release;
    if (external?.digest !== undefined && external.digest !== pack.digest)
      throw new ToolRequestError("tool_not_granted", 404);
    const prepare = input.action === "prepare" || input.action === "mount";
    const unpin = prepare ? await config.pinImage?.(pack.digest) : undefined;
    try {
      return await applyRelease(input.action, release, lease, external);
    } finally {
      unpin?.();
    }
  }

  async function applyRelease(
    action: z.infer<typeof invocation>["action"],
    release: ReturnType<typeof locate>,
    lease: Scope,
    external?: ExternalTool,
  ): Promise<ToolReply> {
    const { toolId, pack } = release;
    let activation: ToolPackActivation | undefined;
    if ("source" in pack) {
      const prepare = action === "prepare" || action === "mount";
      try {
        activation = await config.loadActivation?.(pack, prepare);
        if (prepare && !activation) throw new Error("Missing tool activation");
      } catch {
        if (action === "prepare")
          throw new ToolRequestError("tool_prepare_failed", 503);
        if (action === "mount")
          throw new ToolRequestError("tool_mount_unconfirmed", 503);
        throw new ToolRequestError("tool_operation_unconfirmed", 503);
      }
    }
    const plan = activationPaths(release, activation);
    const {
      releaseVersion,
      mountPath,
      publicRoot,
      lockPath,
      gate,
      entries,
      defaultEntry,
      environment,
      scriptFor,
    } = plan;
    assertCommandActive();
    const scope = {
      ...lease,
      requestId: external?.requestId ?? randomUUID(),
      toolId,
      ...(releaseVersion === undefined ? {} : { version: releaseVersion }),
    };

    if (action === "prepare") {
      try {
        await config.prepareImage(
          pack.digest,
          "source" in pack ? pack.source : undefined,
        );
      } catch {
        throw new ToolRequestError("tool_prepare_failed", 503);
      }
      return {};
    }
    if (action === "run" || action === "env") {
      if (
        !defaultEntry ||
        !(await entriesActive(
          plan,
          recordFor(lease.containerId, await config.inspect()),
        ))
      )
        throw new ToolRequestError("tool_not_active", 409);
      return action === "env"
        ? { environment }
        : { command: defaultEntry.entry };
    }
    if (action === "mount") {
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
      let gateCreated = false;
      try {
        const owner = await config.inspect();
        const record = recordFor(lease.containerId, owner);
        if (
          !attachment.created &&
          (await optional(readFile(gate.path, "utf8"))) === record &&
          (await entriesActive(plan, record))
        ) {
          assertCommandActive();
          return { mountPath: publicRoot ?? mountPath, attachment };
        }
        await withdrawEntries(plan);
        // Tool shims only become visible after the declared programs exist in the workload.
        for (const entry of entries) {
          await access(
            `/proc/${owner.pid}/root${entry.command}`,
            constants.X_OK,
          );
        }
        if (activation && config.root) {
          const root = join(config.root, basename(mountPath));
          for (const target of [
            ...Object.values(activation.commands).map(({ path }) => path),
            ...Object.values(activation.environment ?? {}),
          ]) {
            const resolved = await realpath(join(root, target));
            if (resolved !== root && !resolved.startsWith(root + "/"))
              throw new Error("Activation target escapes the mounted tool");
          }
        }
        await mkdir(config.bin, { recursive: true, mode: 0o755 });
        try {
          await writeFile(lockPath, "", { flag: "wx", mode: 0o444 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        if (activation || ("probe" in pack && pack.probe !== undefined)) {
          if (!config.probe) throw new Error("Missing tool execution probe");
          try {
            const probes = new Map(
              entries.map(({ command, probe }) => [
                JSON.stringify([command, probe]),
                { command, probe },
              ]),
            );
            for (const { command, probe: args } of probes.values()) {
              if (!args) throw new Error("Missing executable probe");
              if (!activation) {
                await config.probe(lease.containerId, command, args);
                continue;
              }
              const name = ".probe-" + randomUUID();
              const stagedPath = join(config.bin, name);
              const stagedEntry = guestBin + "/" + name;
              try {
                await writeFile(stagedPath, scriptFor(stagedEntry, command), {
                  flag: "wx",
                  mode: 0o755,
                });
                await config.probe(lease.containerId, stagedEntry, args);
              } finally {
                await optional(unlink(stagedPath));
              }
            }
          } catch {
            throw new ToolRequestError("tool_execution_unconfirmed", 409);
          }
        }
        for (const entry of new Map(
          entries.map((entry) => [entry.path, entry]),
        ).values()) {
          assertCommandActive();
          const existing = await optional(readFile(entry.path, "utf8"));
          if (
            existing !== undefined &&
            (existing === entry.script || existing === entry.previousScript)
          )
            continue;
          if (existing !== undefined)
            throw new ToolRequestError("tool_command_conflict", 409);
          const directory = dirname(entry.path);
          await mkdir(directory, { recursive: true, mode: 0o755 });
          await publishEntry(entry.path, entry.script, 0o755);
          created.push(entry.path);
        }
        const current = await config.inspect();
        if (record !== recordFor(lease.containerId, current))
          throw new Error("Original container changed during tool activation");
        await publishEntry(gate.path, record, 0o444);
        gateCreated = true;
        assertCommandActive();
      } catch (error) {
        if (gateCreated) await optional(unlink(gate.path));
        for (const path of created) await optional(unlink(path));
        if (attachment.created) {
          try {
            await finishCommandCleanup(async () => {
              const owner = await config.inspect();
              if (!(await toolInUse(owner.pid, mountPath))) {
                await runtime.execute({
                  ...scope,
                  requestId: randomUUID(),
                  kind: RuntimeToolPackKind.Detach,
                });
              }
            });
          } catch {
            // A live or unconfirmed binding remains available for normal unmount.
          }
        }
        if (error instanceof ToolRequestError) throw error;
        throw new ToolRequestError("tool_activation_unconfirmed", 503);
      }
      return { mountPath: publicRoot ?? mountPath, attachment };
    }
    await withdrawEntries(plan);
    await clearStagedToolEntries(config.bin);
    if (action === "deactivate") return {};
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
      if (response.destroyed) return;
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
      const parsed: unknown = JSON.parse(body);
      input = invocation.parse(parsed);
    } catch {
      send(400, { error: "invalid_tool_request" });
      return;
    }
    try {
      const { attachment: _attachment, ...reply } =
        await withToolRequestLifetime(response, () =>
          serialized(() => apply(input)),
        );
      send(200, reply);
    } catch (error) {
      if (error instanceof ToolRequestError)
        send(error.status, { error: error.code });
      else send(503, { error: "tool_operation_unconfirmed" });
    }
  });
  return Object.assign(server, {
    recoverEntries,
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
