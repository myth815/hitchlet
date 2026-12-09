import { z } from "zod";

const commandAlias = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u);
const environmentName = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]{0,63}$/u)
  .refine((name) => name !== "PATH" && !name.startsWith("HITCHLET_"));
const relativeEnvironmentPath = z
  .string()
  .max(256)
  .regex(
    /^\.$|^(?:[A-Za-z0-9_+-][A-Za-z0-9._+-]*\/)*[A-Za-z0-9_+-][A-Za-z0-9._+-]*$/u,
  );

/** Command and environment declarations transported with an immutable tool disk. */
export const ToolPackActivationSchema = z
  .object({
    schemaVersion: z.literal(1),
    defaultCommand: commandAlias,
    commands: z.record(
      commandAlias,
      z
        .object({
          path: z.string().regex(/^bin\/[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u),
          probe: z
            .array(
              z
                .string()
                .max(256)
                .refine((arg) => !arg.includes("\0")),
            )
            .max(16),
        })
        .strict(),
    ),
    environment: z.record(environmentName, relativeEnvironmentPath).optional(),
  })
  .strict()
  .refine(
    (value) =>
      Object.hasOwn(value.commands, value.defaultCommand) &&
      Object.keys(value.commands).length <= 32,
    { path: ["commands"] },
  )
  .refine((value) => Object.keys(value.environment ?? {}).length <= 32, {
    path: ["environment"],
  });
export type ToolPackActivation = z.infer<typeof ToolPackActivationSchema>;
