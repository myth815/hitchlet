import { readFileSync } from "node:fs";
import { LogtoSettings } from "../entrypoints/http/identity/logto.js";
import { z } from "zod";
import {
  SaveArtifactSourceSchema,
  ToolPackIdSchema,
} from "@hitchlet/contracts";
import { HostEnrollmentOriginSchema } from "@hitchlet/contracts/admin";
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
    DISK_LOW_WATER_MIB: z.coerce.number().int().nonnegative().default(0),
    DISK_RESERVE_MIB: z.coerce.number().int().nonnegative().default(0),
    LOG_MAX_BYTES: z.coerce.number().int().min(1024).default(10485760),
    LOG_FILES: z.coerce.number().int().min(1).max(20).default(5),
    DATA_DIR: z.string().min(1),
    HITCHLET_NETBIRD_CONFIG_FILE: z.string().min(1).optional(),
    HITCHLET_WORKSPACE_TEMPLATES_FILE: z.string().min(1).optional(),
    GUI_DIR: z.string().default("/app/gui"),
    HITCHLET_OCI_REGISTRY_ORIGIN:
      SaveArtifactSourceSchema.shape.origin.optional(),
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
    ENGINE_IO_CONCURRENCY: z.coerce.number().int().positive().optional(),
    EXECUTION_MODE: z
      .enum(["disabled", "simulator", "docker", "tart", "hyperv", "registered"])
      .default("disabled"),
    SIMULATOR_DATA_DIR: z.string().min(1).optional(),
    HITCHLET_CONSOLE_PASSWORDS: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? "managed" : v === "true")),
    HITCHLET_SECRET_KEY_FILE: z.string().min(1).optional(),
    HITCHLET_ENROLLMENT_ORIGIN: HostEnrollmentOriginSchema.transform(
      (value) => new URL(value).origin,
    ).optional(),
    HITCHLET_DEVICE_TARGETS_FILE: z.string().min(1).optional(),
    HITCHLET_DEVICE_BIN_DIR: z.string().min(1).optional(),
    HITCHLET_DEVICE_MANAGEMENT_ORIGIN: HostEnrollmentOriginSchema.refine(
      (value) => new URL(value).protocol === "https:",
    )
      .transform((value) => new URL(value).origin)
      .optional(),
    HITCHLET_DEVICE_SSH_TRUST_ON_FIRST_USE: z
      .enum(["true", "false"])
      .optional(),
    HITCHLET_VM_ENGINE_ASSETS_DIR: z.string().min(1).optional(),
    HITCHLET_DOCKER_ENGINE_ASSETS_DIR: z.string().min(1).optional(),
    HITCHLET_TOOL_PACKS_JSON: toolRegistry.optional(),
    HITCHLET_LOGTO: z
      .string()
      .transform((data, context): unknown => {
        try {
          return JSON.parse(data) as unknown;
        } catch {
          context.addIssue({ code: "custom", message: "must be valid JSON" });
          return z.NEVER;
        }
      })
      .pipe(LogtoSettings)
      .optional(),
  })
  .superRefine((config, context) => {
    if (config.DISK_RESERVE_MIB > config.DISK_LOW_WATER_MIB)
      context.addIssue({
        code: "custom",
        path: ["DISK_RESERVE_MIB"],
        message: "must be at most DISK_LOW_WATER_MIB",
      });
    if (config.EXECUTION_MODE === "simulator" && !config.SIMULATOR_DATA_DIR)
      context.addIssue({
        code: "custom",
        path: ["SIMULATOR_DATA_DIR"],
        message: "required when EXECUTION_MODE=simulator",
      });
    if (
      config.HITCHLET_DEVICE_MANAGEMENT_ORIGIN &&
      !config.HITCHLET_SECRET_KEY_FILE
    )
      context.addIssue({
        code: "custom",
        path: ["HITCHLET_SECRET_KEY_FILE"],
        message: "The installation authority requires the local secret store",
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
  })
  .strict();
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const keys = Object.keys(ConfigSchema.shape).filter(
    (key) => key !== "HITCHLET_LOGTO",
  );
  const selected = Object.fromEntries(
    keys.flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])),
  );
  if (env.HITCHLET_LOGTO_FILE) {
    try {
      selected.HITCHLET_LOGTO = readFileSync(env.HITCHLET_LOGTO_FILE, "utf8");
    } catch {
      throw new Error("Cannot read HITCHLET_LOGTO_FILE");
    }
  }
  const result = ConfigSchema.safeParse(selected);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid configuration: ${details}`);
  }
  return result.data;
}
