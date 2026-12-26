import {
  runtimeToolDigestSchema,
  remoteDesktopReleasesSchema,
  storageRootSchema,
} from "@hitchlet/contracts/internal";
import { RuntimeStorageFacts } from "./storage.js";
import { ToolPackIdSchema } from "@hitchlet/contracts";
import { managedCliSchema, RuntimeToolPacks } from "./tool-packs.js";
import { toolRegistrySchema, ToolRegistry } from "./tool-registry.js";
import { stageProjectMother } from "./stage-project-mother.js";
import { toolCachePolicySchema } from "./tool-cache.js";
import { localToolLaunchPlanSchema } from "./local-tool-session.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { FileJournal } from "./journal.js";
import { EnginePreflightError, LocalEngine } from "./engine.js";
import { IptablesFirewall } from "./firewall.js";
import { NetworkWorker } from "./worker.js";
import { createRuntimeServer, listenRuntimeServer } from "./server.js";

const configSchema = z
  .object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    installationId: z.string().min(1),
    runtimeIdentityId: z.string().min(1),
    nativeEngineId: z.string().min(1),
    agentId: z.string().min(1),
    dockerHost: z.string().startsWith("unix://"),
    ipv6SysctlRoot: z.string().min(1),
    storageRoots: z.array(storageRootSchema).default([]),
    toolPacks: z
      .object({
        directory: z
          .string()
          .regex(/^\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/u),
        packs: z
          .record(
            ToolPackIdSchema,
            z.array(runtimeToolDigestSchema).min(1).max(20),
          )
          .refine(
            (packs) => Object.keys(packs).length > 0,
            "A tool registry is required",
          ),
        registry: toolRegistrySchema.optional(),
        desktops: remoteDesktopReleasesSchema.optional(),
        cache: toolCachePolicySchema.prefault({}),
        session: z
          .object({
            cli: managedCliSchema,
            muslLoader: z
              .object({
                path: z.string().startsWith("/"),
                digest: runtimeToolDigestSchema,
              })
              .strict()
              .optional(),
            packages: localToolLaunchPlanSchema,
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    journalFile: z.string().min(1),
    tokenFile: z.string().min(1),
    caFile: z.string().min(1),
    certFile: z.string().min(1),
    keyFile: z.string().min(1),
  })
  .strict();

async function start(): Promise<void> {
  const configPath = process.env.HITCHLET_RUNTIME_AGENT_CONFIG;
  if (!configPath)
    throw new Error(
      "HITCHLET_RUNTIME_AGENT_CONFIG must point to the mounted configuration file",
    );
  const parsed = configSchema.parse(
    JSON.parse(await readFile(configPath, "utf8")),
  );
  if (process.argv[2] === "stage-project-mother") {
    const [repository, manifestDigest, root] = process.argv.slice(3);
    if (
      !repository ||
      !manifestDigest ||
      !root ||
      process.argv.length !== 6 ||
      !parsed.toolPacks?.registry
    )
      throw new Error(
        "stage-project-mother requires a Registry, repository, manifest digest and cache root",
      );
    const result = await stageProjectMother(
      new ToolRegistry(parsed.toolPacks.registry),
      { repository, manifestDigest },
      root,
    );
    process.stdout.write(JSON.stringify(result) + "\n");
    return;
  }
  const engine = new LocalEngine({
    dockerHost: parsed.dockerHost,
    nativeEngineId: parsed.nativeEngineId,
    ipv6SysctlRoot: parsed.ipv6SysctlRoot,
  });
  await engine.assertEngine();
  process.stdout.write(`Hitchlet Runtime Agent Docker mode: ${engine.mode}\n`);
  // Host-chain checks belong to explicit network actions. Storage-only and
  // native-bridge leases do not read or install host firewall policy at startup.
  const journal = new FileJournal(parsed.journalFile);
  await journal.initialize();
  const worker = new NetworkWorker(
    {
      installationId: parsed.installationId,
      runtimeIdentityId: parsed.runtimeIdentityId,
      agentId: parsed.agentId,
    },
    journal,
    engine,
    new IptablesFirewall(),
  );
  const identity = {
    installationId: parsed.installationId,
    runtimeIdentityId: parsed.runtimeIdentityId,
    nativeEngineId: parsed.nativeEngineId,
  };
  const toolPacks = parsed.toolPacks
    ? new RuntimeToolPacks(identity, engine, {
        ...parsed.toolPacks,
        registry: parsed.toolPacks.registry
          ? new ToolRegistry(parsed.toolPacks.registry)
          : undefined,
      })
    : undefined;
  await toolPacks?.claimDirectory().catch((error: unknown) => {
    process.stderr.write("Runtime Agent could not claim its tool directory\n");
    throw error;
  });
  const server = await createRuntimeServer(
    parsed,
    worker,
    new RuntimeStorageFacts(
      identity,
      parsed.storageRoots,
      engine,
      undefined,
      undefined,
      undefined,
      () => journal.epoch,
      process.env.TURBOCLI_WORKSPACE_MOUNT_FACTS_DIRECTORY,
    ),
    undefined,
    toolPacks,
    { ...identity, engine },
  );
  const address = await listenRuntimeServer(server, parsed.host, parsed.port);
  await toolPacks?.restoreSessions();
  const stopToolCache = toolPacks?.startCacheMaintenance();
  process.stdout.write(
    `Hitchlet Runtime Agent listening on ${address.address}:${address.port}\n`,
  );
  const close = (): void => {
    stopToolCache?.();
    server.closeConsumerTunnels?.();
    server.close(() => process.exit(0));
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}

start().catch((error: unknown) => {
  if (error instanceof EnginePreflightError) {
    process.stderr.write(
      "Hitchlet Runtime Agent startup failed: Docker Engine info cannot be verified\n",
    );
  } else {
    process.stderr.write("Hitchlet Runtime Agent startup failed\n");
  }
  process.exitCode = 1;
});
