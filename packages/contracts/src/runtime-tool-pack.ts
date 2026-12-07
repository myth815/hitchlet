import { z } from "zod";
import {
  ToolPackIdSchema,
  toolPackMountPath,
  toolPackMountRoot,
} from "./tool-pack.js";

/** Dedicated container bind reserved for platform-managed, read-only tools. */
export const runtimeToolRoot = toolPackMountRoot;

/** First registered tool pack and its stable directory under the tool root. */
export const legacyRuntimeToolPackId = "vscode";
export const runtimeVsCodeMount =
  `${runtimeToolRoot}/${legacyRuntimeToolPackId}` as const;

/** Fixed actions that can address an allocation, never an arbitrary path. */
export enum RuntimeToolPackKind {
  Prepare = "tool-root.prepare",
  Attach = "tool-pack.attach",
  Detach = "tool-pack.detach",
  Release = "tool-root.release",
}

/** SHA-256 key used by the approved tool-pack directory. */
export const runtimeToolDigestSchema = z
  .string()
  .regex(/^sha256:[a-f0-9]{64}$/u);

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
  toolId: ToolPackIdSchema.optional(),
});

/** Authenticated Controller requests, bound to one Engine and allocation generation. */
export const runtimeToolPackActionSchema = z.discriminatedUnion("kind", [
  target.safeExtend({ kind: z.literal(RuntimeToolPackKind.Prepare) }),
  container.safeExtend({
    kind: z.literal(RuntimeToolPackKind.Attach),
    digest: runtimeToolDigestSchema,
  }),
  container.safeExtend({ kind: z.literal(RuntimeToolPackKind.Detach) }),
  target.safeExtend({ kind: z.literal(RuntimeToolPackKind.Release) }),
]);

/** The command's identity plus the mount read back in the original container. */
export const runtimeToolPackResultSchema = z
  .discriminatedUnion("kind", [
    target.safeExtend({
      kind: z.literal(RuntimeToolPackKind.Prepare),
      rootSource: z.string().regex(/^\//u),
    }),
    container.safeExtend({
      kind: z.literal(RuntimeToolPackKind.Attach),
      digest: runtimeToolDigestSchema,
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
    target.safeExtend({ kind: z.literal(RuntimeToolPackKind.Release) }),
  ])
  .refine(
    (result) =>
      result.kind !== RuntimeToolPackKind.Attach ||
      result.mount.target ===
        toolPackMountPath(result.toolId ?? legacyRuntimeToolPackId),
    { path: ["mount", "target"] },
  );

/** One Runtime request with an exact allocation generation. */
export type RuntimeToolPackAction = z.infer<typeof runtimeToolPackActionSchema>;

/** Runtime response after verifying the requested host/container state. */
export type RuntimeToolPackResult = z.infer<typeof runtimeToolPackResultSchema>;
