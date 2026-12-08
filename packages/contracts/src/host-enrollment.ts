import { z } from "zod";

const id = z.uuid();
const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
const port = z.number().int().min(1).max(65535);
const ipv4 = z.ipv4();
const name = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value));

export const HostEnrollmentStartSchema = z
  .object({
    id,
    name: name.optional(),
  })
  .strict();

export const HostEnrollmentSshSchema = z
  .object({
    host: ipv4,
    port: port.default(22),
    username: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((value) => !/[\x00-\x1f\x7f]/.test(value)),
    fingerprint,
    authentication: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("password"),
          password: z
            .string()
            .min(1)
            .max(1024)
            .refine((value) => !/[\r\n\0]/.test(value)),
        })
        .strict(),
      z
        .object({
          kind: z.literal("key"),
          privateKey: z.string().min(1).max(12000),
          passphrase: z.string().max(1024).optional(),
        })
        .strict(),
    ]),
  })
  .strict();

export const HostEnrollmentAttachmentSchema = z
  .object({
    identity: id,
    name,
    host: ipv4,
    port,
    hostKey: z
      .string()
      .regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/)
      .max(120),
  })
  .strict();

export const HostInventorySnapshotSchema = z
  .object({
    name,
    os: z.enum(["linux", "macos", "windows"]),
    version: z.string().min(1).max(160),
    architecture: z.enum(["amd64", "arm64"]),
    cpu: z.string().min(1).max(240),
    logicalCpu: z.number().int().positive().max(65536),
    memoryMiB: z.number().int().positive().safe(),
    diskMiB: z.number().int().nonnegative().safe(),
    addresses: z.array(z.string().max(128)).max(64),
    backends: z.array(z.enum(["docker", "hyperv", "tart", "kvm"])).max(4),
    collectedAt: z.iso.datetime(),
  })
  .strict();

export const HostEnrollmentStatusSchema = z
  .object({
    id,
    stage: z.enum(["waiting", "initializing", "verifying", "managed"]),
    expiresAt: z.iso.datetime(),
    bootstrapRunning: z.boolean(),
    error: z
      .enum(["bootstrap_failed", "ssh_unreachable", "expired"])
      .nullable(),
    machineId: id.nullable(),
    snapshot: HostInventorySnapshotSchema.nullable(),
  })
  .strict();

export const HostEnrollmentInvitationSchema = HostEnrollmentStatusSchema.extend(
  {
    scripts: z.object({ sh: z.url(), cmd: z.url() }).strict(),
  },
);

export type HostEnrollmentStatus = z.infer<typeof HostEnrollmentStatusSchema>;
export type HostEnrollmentStart = z.infer<typeof HostEnrollmentStartSchema>;
export type HostEnrollmentSsh = z.infer<typeof HostEnrollmentSshSchema>;
export type HostEnrollmentAttachment = z.infer<
  typeof HostEnrollmentAttachmentSchema
>;
export type HostInventorySnapshot = z.infer<typeof HostInventorySnapshotSchema>;
