import { z } from "zod";

/** The engine's existing mounted storage location, expressed in the native OS. */
export const EngineStorageLocationSchema = z
  .object({
    kind: z.enum(["local", "nas"]),
    path: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((path) => {
        const absolute =
          path.startsWith("/") ||
          /^[A-Za-z]:[\\/]/u.test(path) ||
          /^\\\\[^\\/]+\\[^\\/]+/u.test(path);
        return (
          absolute &&
          !/[\u0000-\u001f\u007f]/u.test(path) &&
          !path
            .split(/[\\/]/u)
            .some((segment) => segment === "." || segment === "..")
        );
      }, "Enter a native absolute path without traversal segments"),
  })
  .strict();

/** An immutable selection retained by accepted work across operator changes. */
export const EngineStorageRevisionSchema = EngineStorageLocationSchema.extend({
  revisionId: z.uuid(),
});

/** Compares against the engine's current selection at the moment of saving. */
export const EngineStorageUpdateSchema = EngineStorageLocationSchema.extend({
  expectedRevisionId: z.uuid().nullable(),
});

export type EngineStorageRevision = z.infer<typeof EngineStorageRevisionSchema>;
export type EngineStorageUpdate = z.infer<typeof EngineStorageUpdateSchema>;
export const engineStorageUnconfigured = "engine_storage_unconfigured";
