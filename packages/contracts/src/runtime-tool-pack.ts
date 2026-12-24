import { z } from "zod";
import { DesktopPackSchema } from "./desktop-packs.js";
import {
  StartupToolReceiptSchema,
  ToolPackIdSchema,
  ToolPackVersionSchema,
  toolPackMountPath,
  toolPackMountRoot,
} from "./tool-pack.js";

/** Dedicated container bind reserved for platform-managed, read-only tools. */
export const runtimeToolRoot = toolPackMountRoot;
export const runtimeToolSessionRoot = runtimeToolRoot + "/.hitchlet";
export const runtimeToolBin = runtimeToolSessionRoot + "/bin";
export const runtimeToolCli = runtimeToolBin + "/hitchlet";
export const runtimeToolSocket = runtimeToolSessionRoot + "/control.sock";
export const remoteVncToolId = "remote-vnc";
export const toolReferenceSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,62}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/u);
/** SHA-256 key used by the approved tool-pack directory. */
export const runtimeToolDigestSchema = z
  .string()
  .regex(/^sha256:[a-f0-9]{64}$/u);
export const remoteDesktopReleasesSchema = z.partialRecord(
  DesktopPackSchema,
  runtimeToolDigestSchema,
);

export const dockerToolSessionSchema = z
  .object({
    required: z.array(toolReferenceSchema).max(20),
    musl: z.boolean().optional(),
    startupDigests: z
      .record(toolReferenceSchema, runtimeToolDigestSchema)
      .optional(),
    startupManifestDigests: z
      .record(toolReferenceSchema, runtimeToolDigestSchema)
      .optional(),
  })
  .strict();
export const runtimeToolPurposeSchema = z.enum(["tenant", "validation"]);

/** Fixed actions that can address an allocation, never an arbitrary path. */
export enum RuntimeToolPackKind {
  Prepare = "tool-root.prepare",
  Attach = "tool-pack.attach",
  Detach = "tool-pack.detach",
  Ready = "tool-session.ready",
  Resolve = "tool-session.resolve",
  Release = "tool-root.release",
}

const target = z
  .object({
    requestId: z.string().uuid(),
    installationId: z.string().min(1).max(128),
    runtimeIdentityId: z.string().min(1).max(128),
    nativeEngineId: z.string().min(1).max(128),
    allocationId: z.string().min(1).max(128),
    generation: z.number().int().positive(),
  })
  .strict();

const container = target.safeExtend({
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  toolId: ToolPackIdSchema,
  version: ToolPackVersionSchema.optional(),
});

/** Authenticated Controller requests, bound to one Engine and allocation generation. */
export const runtimeToolPackActionSchema = z.discriminatedUnion("kind", [
  target.safeExtend({
    kind: z.literal(RuntimeToolPackKind.Prepare),
    session: dockerToolSessionSchema.optional(),
    purpose: runtimeToolPurposeSchema.optional(),
  }),
  container.safeExtend({
    kind: z.literal(RuntimeToolPackKind.Attach),
    digest: runtimeToolDigestSchema,
  }),
  container.safeExtend({ kind: z.literal(RuntimeToolPackKind.Detach) }),
  container
    .omit({ version: true })
    .safeExtend({ kind: z.literal(RuntimeToolPackKind.Resolve) }),
  target.safeExtend({
    kind: z.literal(RuntimeToolPackKind.Ready),
    containerId: container.shape.containerId,
  }),
  target.safeExtend({ kind: z.literal(RuntimeToolPackKind.Release) }),
]);

/** The command's identity plus the mount read back in the original container. */
export const runtimeToolPackResultSchema = z
  .discriminatedUnion("kind", [
    target.safeExtend({
      kind: z.literal(RuntimeToolPackKind.Prepare),
      rootSource: z.string().regex(/^\//u),
      session: dockerToolSessionSchema.optional(),
      purpose: runtimeToolPurposeSchema.optional(),
      loader: z
        .string()
        .regex(/^ld-musl-(?:aarch64|x86_64)\.so\.1$/u)
        .optional(),
    }),
    container.safeExtend({
      kind: z.literal(RuntimeToolPackKind.Attach),
      digest: runtimeToolDigestSchema,
      created: z.boolean().optional(),
      mount: z
        .object({
          id: z.string().regex(/^\d+$/u),
          device: z.string().regex(/^\d+:\d+$/u),
          source: z.string().min(1),
          target: z.string(),
          filesystem: z.literal("ext4"),
          readOnly: z.literal(true),
        })
        .strict(),
    }),
    container.safeExtend({ kind: z.literal(RuntimeToolPackKind.Detach) }),
    container.omit({ version: true }).safeExtend({
      kind: z.literal(RuntimeToolPackKind.Resolve),
      managed: z.boolean(),
      desktopReleases: remoteDesktopReleasesSchema.optional(),
      release: z
        .object({
          version: ToolPackVersionSchema,
          digest: runtimeToolDigestSchema,
        })
        .strict()
        .nullable(),
    }),
    target.safeExtend({
      kind: z.literal(RuntimeToolPackKind.Ready),
      containerId: container.shape.containerId,
      ready: z.boolean(),
      startupTools: z.array(StartupToolReceiptSchema).max(20).optional(),
    }),
    target.safeExtend({ kind: z.literal(RuntimeToolPackKind.Release) }),
  ])
  .refine(
    (result) =>
      result.kind !== RuntimeToolPackKind.Attach ||
      result.mount.target === toolPackMountPath(result.toolId, result.version),
    { path: ["mount", "target"] },
  );

/** One Runtime request with an exact allocation generation. */
export type RuntimeToolPackAction = z.infer<typeof runtimeToolPackActionSchema>;

/** Runtime response after verifying the requested host/container state. */
export type RuntimeToolPackResult = z.infer<typeof runtimeToolPackResultSchema>;
