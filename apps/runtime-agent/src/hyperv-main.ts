import {
  EngineStorageLocationSchema,
  type EngineStorageBacking,
} from "@hitchlet/contracts/admin";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  hyperVAbsolutePathSchema,
  hyperVStoragePathSchema,
} from "@hitchlet/contracts/internal";
import {
  HyperVLocalDriver,
  hyperVRequestSchema,
  runHyperVNative,
  type HyperVNativeRunner,
} from "./drivers/hyperv.js";
import type { HyperVGuestBootstrapPort } from "./drivers/hyperv-guest.js";
import { FileJournal } from "./journal.js";
import {
  prewarmToolDisk,
  checkCachedToolDisk,
  listCachedToolDisks,
} from "./hyperv-tool-disks.js";
import { canonical, hash } from "./canonical.js";
import { HyperVStandbyGuest } from "./drivers/hyperv-standby-guest.js";
import { HyperVTemplateRegistry } from "./hyperv-templates.js";
import {
  createPowerShellDirectBootstrap,
  createPowerShellDirectInteractiveAccess,
} from "./drivers/hyperv-powershell-direct.js";
import {
  createHyperVRuntimeOperations,
  createHyperVRuntimeServer,
} from "./hyperv-server.js";
import { listenRuntimeServer } from "./http-transport.js";
import { HyperVRegistryStage } from "./drivers/hyperv-registry-stage.js";
import { HyperVArchiveSessions } from "./drivers/hyperv-archive.js";
import { serveVmRuntimeStdio } from "./vm-stdio.js";

const localPath = z
  .string()
  .min(1)
  .refine(isAbsolute, "Absolute local state/credential path required");
const driverConfig = z.object({
  installationId: z.string().min(1).max(200),
  runtimeIdentityId: z.string().min(1).max(200),
  stateDirectory: localPath,
  workRoot: hyperVAbsolutePathSchema,
  windowsStandby: z.literal(true).optional(),
  runningStandbyRequestFile: localPath.optional(),
  storageRoots: z
    .array(
      EngineStorageLocationSchema.extend({ path: hyperVStoragePathSchema }),
    )
    .default([]),
  guestBootstrap: z
    .object({
      kind: z.literal("powershell_direct_windows_v1"),
      credentialFile: localPath,
    })
    .strict()
    .optional(),
});
const nativeConfig = driverConfig.superRefine((c, ctx) => {
  if (c.runningStandbyRequestFile && (!c.windowsStandby || c.guestBootstrap))
    ctx.addIssue({
      code: "custom",
      message: "Running standby requires allocation-local Windows first boot",
      path: ["runningStandbyRequestFile"],
    });
  if (win32.normalize(c.workRoot) === win32.parse(c.workRoot).root)
    ctx.addIssue({
      code: "custom",
      message: "Hyper-V work root must be a dedicated directory",
      path: ["workRoot"],
    });
  if (resolve(c.stateDirectory) === resolve(c.stateDirectory, ".."))
    ctx.addIssue({
      code: "custom",
      message: "Runtime state must have a dedicated directory",
      path: ["stateDirectory"],
    });
});
const configSchema = nativeConfig
  .safeExtend({
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(1).max(65535),
    tokenFile: localPath,
    caFile: localPath,
    certFile: localPath,
    keyFile: localPath,
  })
  .strict();
export const parseHyperVRuntimeConfig = (value: unknown) =>
  configSchema.parse(value);
export type HyperVRuntimeConfig = z.infer<typeof configSchema>;
const rootSchema = z
  .object({
    path: z.string().min(1),
    device: z.string().min(1),
    inode: z.string().min(1),
  })
  .strict();
type RootIdentity = z.infer<typeof rootSchema>;
/** Narrow filesystem seam for tests on a non-Windows development host. */
type InspectWorkRoot = (path: string, create: boolean) => Promise<RootIdentity>;
const namespaceSchema = z
  .object({
    version: z.literal(1),
    nativeRuntimeNamespaceId: z.string().uuid(),
    installationId: z.string().min(1),
    runtimeIdentityId: z.string().min(1),
    configuredWorkRoot: hyperVAbsolutePathSchema,
    root: rootSchema,
  })
  .strict();
async function inspectWorkRoot(
  path: string,
  create: boolean,
): Promise<RootIdentity> {
  if (!isAbsolute(path))
    throw Error("Windows absolute work root is unavailable on this host");
  if (create) await mkdir(path, { recursive: true });
  const actual = await realpath(path),
    info = await stat(actual, { bigint: true });
  if (!info.isDirectory()) throw Error("Hyper-V work root is not a directory");
  return {
    path: actual.toLowerCase(),
    device: String(info.dev),
    inode: String(info.ino),
  };
}
/** Explicit identity initialization, never called automatically by server startup. No credentials are generated. */
export async function initializeHyperVNamespace(
  raw: unknown,
  inspectRoot: InspectWorkRoot = inspectWorkRoot,
): Promise<string> {
  const c = nativeConfig.parse(raw);
  const root = rootSchema.parse(await inspectRoot(c.workRoot, true));
  await mkdir(c.stateDirectory, { recursive: true, mode: 0o700 });
  const file = await open(
    join(c.stateDirectory, "namespace.json"),
    "wx",
    0o600,
  );
  const marker = namespaceSchema.parse({
    version: 1,
    nativeRuntimeNamespaceId: randomUUID(),
    installationId: c.installationId,
    runtimeIdentityId: c.runtimeIdentityId,
    configuredWorkRoot: win32.normalize(c.workRoot).toLowerCase(),
    root,
  });
  try {
    await file.writeFile(JSON.stringify(marker) + "\n");
    await file.sync();
  } finally {
    await file.close();
  }
  return marker.nativeRuntimeNamespaceId;
}
// Artifact prewarming writes only to Runtime state. VM actions additionally
// bind the live working volume before they inspect or mutate an allocation.
async function configuredNamespace(c: z.infer<typeof nativeConfig>) {
  const marker = namespaceSchema.parse(
    JSON.parse(
      await readFile(join(c.stateDirectory, "namespace.json"), "utf8"),
    ),
  );
  if (
    marker.installationId !== c.installationId ||
    marker.runtimeIdentityId !== c.runtimeIdentityId ||
    marker.configuredWorkRoot !== win32.normalize(c.workRoot).toLowerCase()
  )
    throw Error("hyperv_namespace_binding_mismatch");
  return marker;
}
export async function readHyperVNamespace(
  raw: unknown,
  inspectRoot: InspectWorkRoot = inspectWorkRoot,
): Promise<string> {
  const c = nativeConfig.parse(raw);
  const marker = await configuredNamespace(c);
  const root = rootSchema.parse(await inspectRoot(c.workRoot, false));
  if (
    marker.root.path !== root.path ||
    marker.root.device !== root.device ||
    marker.root.inode !== root.inode
  )
    throw Error("hyperv_namespace_binding_mismatch");
  return marker.nativeRuntimeNamespaceId;
}
async function createHyperVLocalRuntime(
  raw: unknown,
  dependencies: {
    inspectRoot?: InspectWorkRoot;
    nativeRunner?: HyperVNativeRunner;
    guestBootstrap?: HyperVGuestBootstrapPort;
    guestInteractive?: import("./drivers/hyperv-interactive.js").HyperVGuestInteractivePort;
    prepareRetainedWindowsSystem?: import("./drivers/hyperv.js").HyperVPrepareCheckoutAccess;
  } = {},
  serve = false,
) {
  const config = nativeConfig.parse(raw);
  const namespaceId = await readHyperVNamespace(
    config,
    dependencies.inspectRoot,
  );
  const shutdown = new AbortController();
  const standbyGuest =
    serve && config.runningStandbyRequestFile && !dependencies.guestBootstrap
      ? new HyperVStandbyGuest(shutdown.signal)
      : undefined;
  const credentialFile =
    config.guestBootstrap?.credentialFile ??
    ((identity: import("@hitchlet/contracts/internal").VmAllocationIdentity) =>
      driver.windowsCredential(identity));
  const guestBootstrap =
    dependencies.guestBootstrap ??
    createPowerShellDirectBootstrap({
      credentialFile,
      ...(standbyGuest && { run: standbyGuest.run }),
    });
  const prepareRetainedWindowsSystem =
    dependencies.prepareRetainedWindowsSystem ??
    (typeof credentialFile === "string" && guestBootstrap.rekey
      ? async () => {
          const info = await lstat(credentialFile);
          if (
            !info.isFile() ||
            info.isSymbolicLink() ||
            win32.normalize(await realpath(credentialFile)).toLowerCase() !==
              win32.normalize(credentialFile).toLowerCase()
          )
            throw Error(
              "Hyper-V retained Windows requires a protected local guest credential",
            );
        }
      : undefined);
  const registry = new HyperVTemplateRegistry(
    join(config.stateDirectory, "templates"),
    namespaceId,
    (checkoutSource) =>
      runHyperVNative({ action: "checkout-source", checkoutSource }, 25_000),
  );
  const templates = () => registry.facts();
  const approvedStorage = new Map(
    config.storageRoots.map(
      (location) =>
        [win32.normalize(location.path).toLowerCase(), location] as const,
    ),
  );
  const inspectStorageRoot = dependencies.inspectRoot ?? inspectWorkRoot;
  const storageAt = async (
    path: string,
  ): Promise<EngineStorageBacking | undefined> => {
    const normalized = win32.normalize(path).toLowerCase();
    const location = approvedStorage.get(normalized);
    if (!location || normalized === win32.parse(normalized).root)
      return undefined;
    try {
      const facts = await inspectStorageRoot(location.path, false);
      if (win32.normalize(facts.path).toLowerCase() !== normalized)
        return undefined;
      return {
        ...location,
        backingId: hash({ ...facts, path: normalized }).slice("sha256:".length),
      };
    } catch {
      return undefined;
    }
  };
  const driver: HyperVLocalDriver = new HyperVLocalDriver({
    storageAt,
    verifyTemplate: async (template) => {
      if (
        !(await templates()).some(
          (proof) => canonical(proof.template) === canonical(template),
        )
      )
        throw Error("Hyper-V sealed template changed before allocation");
    },
    manifestDirectory: join(config.stateDirectory, "allocations"),
    workRoot: config.workRoot,
    cachedToolDisks: () =>
      listCachedToolDisks(join(config.stateDirectory, "tool-disks")),
    verifyToolDisk: (digest) =>
      checkCachedToolDisk(join(config.stateDirectory, "tool-disks"), digest),
    ...(dependencies.nativeRunner ? { run: dependencies.nativeRunner } : {}),
    windowsFirstBoot: !config.guestBootstrap && !dependencies.guestBootstrap,
    windowsStandby: config.windowsStandby === true,
    ...(standbyGuest && { standbyGuest, shutdownSignal: shutdown.signal }),
    guestBootstrap,
    ...(typeof credentialFile === "string" && {
      workspaceCredentialFile: credentialFile,
    }),
    guestInteractive:
      dependencies.guestInteractive ??
      createPowerShellDirectInteractiveAccess({ credentialFile }),
  });
  const journal = new FileJournal(join(config.stateDirectory, "journal.json"));
  await journal.initialize();
  return {
    config,
    driver,
    journal,
    namespaceId,
    storageAt,
    templates,
    prepareRetainedWindowsSystem,
    closeNativeWork() {
      shutdown.abort();
      driver.closeProvisionInspections();
    },
  };
}

function prepareConfiguredStandby(
  runtime: Awaited<ReturnType<typeof createHyperVLocalRuntime>>,
): void {
  const file = runtime.config.runningStandbyRequestFile;
  if (!file) return;
  void prepare(file).catch(() => {
    process.stderr.write(
      "Configured Windows running standby was not prepared\n",
    );
  });
  async function prepare(requestFile: string): Promise<void> {
    const request = await readStandbyRequest(requestFile, runtime.config);
    // If this same startup request has already made a VM, its independent
    // credential stays in the owned directory through atomic tenant transfer.
    // Reboot must not recreate the original infrastructure identity meanwhile.
    try {
      await stat(runtime.driver.windowsStandbyCredential(request));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const id = await runtime.driver.prepareStandby(request, "running");
    // stderr is diagnostic-only, including for the device's stdio transport.
    process.stderr.write(JSON.stringify({ hypervRunningStandby: id }) + "\n");
  }
}

async function readStandbyRequest(
  file: string,
  config: Pick<
    z.infer<typeof nativeConfig>,
    "installationId" | "runtimeIdentityId"
  >,
) {
  const request = hyperVRequestSchema.parse(
    JSON.parse(await readFile(file, "utf8")),
  );
  if (
    request.identity.installationId !== config.installationId ||
    request.identity.runtimeIdentityId !== config.runtimeIdentityId
  )
    throw Error("Standby request is outside the configured Runtime");
  return request;
}

export async function createHyperVRuntimeApplication(
  raw: unknown,
  dependencies: Parameters<typeof createHyperVLocalRuntime>[1] = {},
) {
  const config = parseHyperVRuntimeConfig(raw);
  const runtime = await createHyperVLocalRuntime(config, dependencies, true);
  const server = await createHyperVRuntimeServer(
    { ...config, nativeRuntimeNamespaceId: runtime.namespaceId },
    runtime.driver,
    runtime.journal,
    runtime.templates,
    runtime.prepareRetainedWindowsSystem,
  );
  server.once("close", runtime.closeNativeWork);
  return { ...runtime, config, server };
}
const cliCommand = z.union([
  z.tuple([]),
  z.tuple([
    z.literal("--prepare-windows-standby"),
    z.string().min(1),
    z.enum(["running", "saved"]),
  ]),
  z.tuple([z.literal("--discard-windows-standby"), z.string().min(1)]),
  z.tuple([z.enum(["--stdio", "--init"])]),
  z.tuple([
    z.enum(["--seal-template", "--inspect-template"]),
    z.string().min(1),
  ]),
  z.tuple([
    z.literal("--prewarm-tool-disk"),
    z.string().min(1),
    z.string().min(1),
    z.string().min(1),
    z.string().min(1).optional(),
  ]),
]);

async function start(command: z.infer<typeof cliCommand>) {
  const file = process.env.HITCHLET_HYPERV_RUNTIME_CONFIG;
  if (!file) throw Error("hyperv_runtime_config_required");
  const raw: unknown = JSON.parse(await readFile(file, "utf8"));
  if (
    command[0] === "--prepare-windows-standby" ||
    command[0] === "--discard-windows-standby"
  ) {
    const { config, driver } = await createHyperVLocalRuntime(raw);
    const request = await readStandbyRequest(command[1], config);
    if (command[0] === "--discard-windows-standby") {
      await driver.discardStandby(request);
      process.stdout.write("absent\n");
      return;
    }
    const id = await driver.prepareStandby(request, command[2]);
    process.stdout.write(id + "\n");
    return;
  }
  if (command[0] === "--prewarm-tool-disk") {
    const c = nativeConfig.parse(raw);
    await configuredNamespace(c);
    const [, origin, repository, manifestDigest, credentialFile] = command;
    const digest = await prewarmToolDisk(
      join(c.stateDirectory, "tool-disks"),
      { origin, repository, manifestDigest },
      credentialFile
        ? JSON.parse(await readFile(credentialFile, "utf8"))
        : undefined,
    );
    process.stdout.write(digest + "\n");
    return;
  }
  if (command[0] === "--init") {
    const id = await initializeHyperVNamespace(raw);
    process.stdout.write(`Hyper-V namespace initialized: ${id}\n`);
    return;
  }
  if (command[0] === "--seal-template" || command[0] === "--inspect-template") {
    const c = nativeConfig.parse(raw),
      namespace = await readHyperVNamespace(c);
    const proof = await new HyperVTemplateRegistry(
      join(c.stateDirectory, "templates"),
      namespace,
    ).seal(
      JSON.parse(await readFile(command[1], "utf8")),
      command[0] === "--inspect-template",
    );
    process.stdout.write(JSON.stringify(proof) + "\n");
    return;
  }
  if (command[0] === "--stdio") {
    const runtime = await createHyperVLocalRuntime(raw, {}, true);
    prepareConfiguredStandby(runtime);
    const lifetime = new AbortController();
    const operations = createHyperVRuntimeOperations(
      { ...runtime.config, nativeRuntimeNamespaceId: runtime.namespaceId },
      runtime.driver,
      runtime.journal,
      runtime.templates,
      runtime.prepareRetainedWindowsSystem,
    );
    const stage = new HyperVRegistryStage(
      runtime.config,
      runtime.storageAt,
      runtime.driver,
    );
    const archives = new HyperVArchiveSessions(
      runtime.driver,
      runtime.config,
      stage,
    );
    return await serveVmRuntimeStdio(
      {
        archive: (input) => archives.exchange(input),
        closeArchive: () => archives.closeAll(),
        facts: operations.facts,
        action: (input) => operations.action(input, lifetime.signal),
        ...("content" in operations && {
          content: operations.content,
          close: operations.closeContent,
        }),
      },
      runtime.namespaceId,
      process.stdin,
      process.stdout,
      () => {
        lifetime.abort();
        runtime.closeNativeWork();
      },
    );
  }
  const app = await createHyperVRuntimeApplication(raw);
  const address = await listenRuntimeServer(
    app.server,
    app.config.host,
    app.config.port,
  );
  process.stdout.write(
    `Hitchlet Hyper-V Runtime Agent listening on ${address.address}:${address.port}\n`,
  );
  prepareConfiguredStandby(app);
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    app.closeNativeWork();
    app.server.close(() => {
      process.exitCode = 0;
    });
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const command = cliCommand.safeParse(process.argv.slice(2));
  if (!command.success) {
    process.stderr.write(
      "Usage: hyperv-main [--stdio | --init | --prepare-windows-standby request.json running|saved | --discard-windows-standby request.json | --seal-template descriptor.json | --inspect-template descriptor.json | --prewarm-tool-disk origin repository manifest-digest [credential-file]]\n",
    );
    process.exitCode = 1;
  } else
    void start(command.data).catch(() => {
      process.stderr.write(
        command.data[0] === "--prewarm-tool-disk"
          ? "Hyper-V tool disk prewarm failed\n"
          : "Hitchlet Hyper-V Runtime initialization/startup failed\n",
      );
      process.exitCode = 1;
    });
}
