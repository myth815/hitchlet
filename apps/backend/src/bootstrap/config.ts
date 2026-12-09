import { z } from "zod";
import { ToolPackIdSchema } from "@hitchlet/contracts";
import { runtimeToolDigestSchema } from "@hitchlet/contracts/internal";

const toolRegistry = z
  .string()
  .transform((value, context): unknown => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue({
        code: "custom",
        message: "expected a JSON object of approved tool digests",
      });
      return z.NEVER;
    }
  })
  .pipe(z.record(ToolPackIdSchema, runtimeToolDigestSchema));

const ConfigSchema = z
  .object({
    HOST: z.string().default("0.0.0.0"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    BACKUP_DAILY_COPIES: z.coerce.number().int().min(1).max(365).default(7),
    BACKUP_WEEKLY_COPIES: z.coerce.number().int().min(1).max(52).default(4),
    DISK_LOW_WATER_MIB: z.coerce.number().int().min(1).default(1024),
    DISK_RESERVE_MIB: z.coerce.number().int().min(1).default(128),
    IMAGE_PULL_BUDGET_MIB: z.coerce.number().int().min(1).default(8192),
    LOG_MAX_BYTES: z.coerce.number().int().min(1024).default(10485760),
    LOG_FILES: z.coerce.number().int().min(1).max(20).default(5),
    DATA_DIR: z.string().min(1),
    GUI_DIR: z.string().default("/app/gui"),
    HITCHLET_OCI_CACHE_ORIGIN: z
      .url()
      .refine((value): boolean => {
        const parsed: URL = new URL(value);
        return (
          ["http:", "https:"].includes(parsed.protocol) &&
          parsed.origin === value.replace(/\/$/u, "")
        );
      })
      .transform((value): string => new URL(value).origin)
      .optional(),
    EXECUTION_MODE: z
      .enum(["disabled", "simulator", "docker", "tart", "hyperv", "registered"])
      .default("disabled"),
    SIMULATOR_DATA_DIR: z.string().min(1).optional(),
    HITCHLET_CONSOLE_PASSWORDS: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    HITCHLET_POWER_CONFIG: z.string().min(1).optional(),
    HITCHLET_SECRET_KEY_FILE: z.string().min(1).optional(),
    HITCHLET_ENROLLMENT_ORIGIN: z
      .url()
      .transform((value) => new URL(value))
      .refine(
        (url) =>
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          url.pathname === "/" &&
          !url.search &&
          !url.hash,
      )
      .transform((url) => url.origin)
      .optional(),
    HITCHLET_ENROLLMENT_SSH_SOURCE: z.ipv4().optional(),
    HITCHLET_TOOL_PACKS_JSON: toolRegistry.optional(),
    COOKIE_SECURE: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
  })
  .superRefine((config, context) => {
    if (
      (config.HITCHLET_ENROLLMENT_ORIGIN ||
        config.HITCHLET_ENROLLMENT_SSH_SOURCE) &&
      !(
        config.HITCHLET_ENROLLMENT_ORIGIN &&
        config.HITCHLET_ENROLLMENT_SSH_SOURCE &&
        config.HITCHLET_SECRET_KEY_FILE
      )
    )
      context.addIssue({
        code: "custom",
        path: ["HITCHLET_ENROLLMENT_ORIGIN"],
        message: "requires the HTTPS origin, SSH source and secret key file",
      });

    if (config.DISK_RESERVE_MIB >= config.DISK_LOW_WATER_MIB)
      context.addIssue({
        code: "custom",
        path: ["DISK_RESERVE_MIB"],
        message: "must be below DISK_LOW_WATER_MIB",
      });
    if (config.EXECUTION_MODE === "simulator" && !config.SIMULATOR_DATA_DIR)
      context.addIssue({
        code: "custom",
        path: ["SIMULATOR_DATA_DIR"],
        message: "required when EXECUTION_MODE=simulator",
      });
    if (
      (config.EXECUTION_MODE === "docker" ||
        config.EXECUTION_MODE === "tart" ||
        config.EXECUTION_MODE === "hyperv" ||
        config.EXECUTION_MODE === "registered") &&
      !config.HITCHLET_SECRET_KEY_FILE
    )
      context.addIssue({
        code: "custom",
        path: ["HITCHLET_SECRET_KEY_FILE"],
        message:
          "required when EXECUTION_MODE=docker, tart, hyperv or registered",
      });
    if (
      !config.COOKIE_SECURE &&
      !["localhost", "127.0.0.1", "::1"].includes(config.HOST)
    )
      context.addIssue({
        code: "custom",
        path: ["COOKIE_SECURE"],
        message: "false is allowed only when HOST is loopback",
      });
  })
  .strict();
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const keys = [
    "HOST",
    "PORT",
    "LOG_LEVEL",
    "BACKUP_DAILY_COPIES",
    "BACKUP_WEEKLY_COPIES",
    "DISK_LOW_WATER_MIB",
    "DISK_RESERVE_MIB",
    "IMAGE_PULL_BUDGET_MIB",
    "LOG_MAX_BYTES",
    "LOG_FILES",
    "DATA_DIR",
    "GUI_DIR",
    "HITCHLET_OCI_CACHE_ORIGIN",
    "EXECUTION_MODE",
    "SIMULATOR_DATA_DIR",
    "HITCHLET_SECRET_KEY_FILE",
    "HITCHLET_ENROLLMENT_ORIGIN",
    "HITCHLET_ENROLLMENT_SSH_SOURCE",
    "HITCHLET_TOOL_PACKS_JSON",
    "HITCHLET_POWER_CONFIG",
    "HITCHLET_CONSOLE_PASSWORDS",
    "COOKIE_SECURE",
  ] as const;
  const selected = Object.fromEntries(
    keys.flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])),
  );
  const result = ConfigSchema.safeParse(selected);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid configuration: ${details}`);
  }
  return result.data;
}
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        /authorization|token|secret|password|credential|cookie/i.test(key)
          ? "[REDACTED]"
          : redact(item),
      ]),
    );
  }
  return value;
}
